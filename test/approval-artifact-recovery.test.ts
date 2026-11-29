import { QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { approvalRecoveryMetricEvent, DynamoApprovalRecoveryQueue, recoverApprovalArtifacts } from
  "../src/hosted/approval-artifact-recovery.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const promptId = "00000000-0000-4000-8000-000000000003";
const artifactId = "00000000-0000-4000-8000-000000000004";
const row = { pk: `CANDIDATE#${candidateId}`,
  sk: `QUESTION_APPROVAL_ATTEMPT#${runId}#${promptId}`,
  candidateId, runId, promptId, artifactId,
  approvalRecoveryPk: "DUE" as const, approvalRecoveryDue: 1_800_000_000, recoveryPass: 0 };
const now = 1_800_000_001;

describe("approval artifact recovery scheduler", () => {
  it("queries only due attempts in a bounded sparse index and scopes claims", async () => {
    const commands: (QueryCommand | UpdateCommand)[] = [];
    const db = { send: async (command: QueryCommand | UpdateCommand) => {
      commands.push(command);
      if (command instanceof QueryCommand) return { Items: [row] };
      return {};
    } } as unknown as Pick<DynamoDBDocumentClient, "send">;
    const queue = new DynamoApprovalRecoveryQueue(db, "openapply-staging-run-ledger");
    const reconcileApprovalArtifact = vi.fn(async () => "purged" as const);
    const result = await recoverApprovalArtifacts(queue, { reconcileApprovalArtifact }, now);
    expect(result).toEqual({ due: 1, claimed: 1, skipped: 0, preserved: 0,
      purged: 1, pending: 0, none: 0, failed: 0,
      hasMoreDue: false, oldestOverdueSeconds: 1 });
    expect(reconcileApprovalArtifact).toHaveBeenCalledWith(candidateId, runId, promptId);
    const query = commands[0] as QueryCommand;
    expect(query.input.IndexName).toBe("ApprovalRecoveryDueIndex");
    expect(query.input.Limit).toBe(25);
    expect(query.input.KeyConditionExpression).toContain("approvalRecoveryDue<=:now");
    const claim = commands[1] as UpdateCommand;
    expect(claim.input.Key).toEqual({ pk: row.pk, sk: row.sk });
    expect(claim.input.ConditionExpression).toContain("artifactId=:artifact");
    expect(claim.input.ExpressionAttributeValues?.[":lease"]).toBe(now + 120);
    const finish = commands[2] as UpdateCommand;
    expect(finish.input.ExpressionAttributeValues?.[":next"]).toBe(now + 3600);
    expect(finish.input.ExpressionAttributeValues?.[":nextPass"]).toBe(1);
  });

  it("skips a stale GSI row when another scheduler already claimed it", async () => {
    const db = { send: async (command: QueryCommand | UpdateCommand) => {
      if (command instanceof QueryCommand) return { Items: [row] };
      throw Object.assign(new Error("race"), { name: "ConditionalCheckFailedException" });
    } } as unknown as Pick<DynamoDBDocumentClient, "send">;
    const reconcileApprovalArtifact = vi.fn();
    const result = await recoverApprovalArtifacts(
      new DynamoApprovalRecoveryQueue(db, "openapply-staging-run-ledger"),
      { reconcileApprovalArtifact }, now);
    expect(result.skipped).toBe(1);
    expect(reconcileApprovalArtifact).not.toHaveBeenCalled();
  });

  it("leaves failed attempts leased for a later tick without logging identifiers", async () => {
    const commands: UpdateCommand[] = [];
    const db = { send: async (command: QueryCommand | UpdateCommand) => {
      if (command instanceof QueryCommand) return { Items: [row] };
      commands.push(command);
      return {};
    } } as unknown as Pick<DynamoDBDocumentClient, "send">;
    const result = await recoverApprovalArtifacts(
      new DynamoApprovalRecoveryQueue(db, "openapply-staging-run-ledger"),
      { reconcileApprovalArtifact: async () => { throw new Error("private answer"); } }, now);
    expect(result.failed).toBe(1);
    expect(commands).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private answer");
    expect(JSON.stringify(result)).not.toContain(candidateId);
  });

  it("finishes preserved attempts and expires purged attempts after repeat sweeps", async () => {
    const commands: UpdateCommand[] = [];
    const db = { send: async (command: UpdateCommand) => {
      commands.push(command); return {};
    } } as unknown as Pick<DynamoDBDocumentClient, "send">;
    const queue = new DynamoApprovalRecoveryQueue(db, "openapply-staging-run-ledger");
    await queue.finish(row, "00000000-0000-4000-8000-000000000005", now, "preserved");
    await queue.finish({ ...row, recoveryPass: 3 },
      "00000000-0000-4000-8000-000000000006", now, "purged");
    expect(commands.every(command => command.input.UpdateExpression?.startsWith("REMOVE")))
      .toBe(true);
  });

  it("rejects cross-tenant or malformed index rows before touching storage", async () => {
    const db = { send: async () => ({ Items: [{ ...row,
      pk: "CANDIDATE#00000000-0000-4000-8000-000000000099" }] }) } as unknown as
      Pick<DynamoDBDocumentClient, "send">;
    const queue = new DynamoApprovalRecoveryQueue(db, "openapply-staging-run-ledger");
    await expect(queue.due(now)).rejects.toThrow("identity mismatch");
    await expect(queue.due(now, 26)).rejects.toThrow("window");
  });

  it("signals a saturated first page and oldest overdue age without a second query", async () => {
    const queries: QueryCommand[] = [];
    const db = { send: async (command: QueryCommand) => {
      queries.push(command);
      return { Items: Array.from({ length: 25 }, () => row),
        LastEvaluatedKey: { pk: row.pk, sk: row.sk } };
    } } as unknown as Pick<DynamoDBDocumentClient, "send">;
    const queue = new DynamoApprovalRecoveryQueue(db, "openapply-staging-run-ledger");
    const page = await queue.due(now + 901);
    expect(page.rows).toHaveLength(25);
    expect(page.hasMoreDue).toBe(true);
    expect(page.oldestOverdueSeconds).toBe(902);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.input.Limit).toBe(25);
    const event = approvalRecoveryMetricEvent({ due: 25, claimed: 25, skipped: 0,
      preserved: 0, purged: 25, pending: 0, none: 0, failed: 0,
      hasMoreDue: page.hasMoreDue, oldestOverdueSeconds: page.oldestOverdueSeconds }, now + 901);
    expect(event.ApprovalRecoveryHasMoreDue).toBe(1);
    expect(event.ApprovalRecoveryOldestOverdueSeconds).toBe(902);
    expect(event._aws.CloudWatchMetrics[0]?.Dimensions).toEqual([[]]);
    expect(JSON.stringify(event)).not.toContain(candidateId);
    expect(JSON.stringify(event)).not.toContain(artifactId);
  });

  it("reports an empty backlog as zero age and zero saturation", async () => {
    const db = { send: async () => ({ Items: [] }) } as unknown as
      Pick<DynamoDBDocumentClient, "send">;
    const page = await new DynamoApprovalRecoveryQueue(db, "openapply-staging-run-ledger").due(now);
    expect(page).toEqual({ rows: [], hasMoreDue: false, oldestOverdueSeconds: 0 });
  });
});

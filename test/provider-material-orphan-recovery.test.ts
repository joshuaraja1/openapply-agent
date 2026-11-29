import { GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { providerInputsObjectKey, verifiedJobPdfObjectKey } from "../src/cloud/candidate-vault.js";
import { DynamoProviderOrphanQueue, DynamoProviderOrphanReconciler,
  recoverProviderOrphans } from "../src/cloud/provider-material-orphan-recovery.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const attestationId = "00000000-0000-4000-8000-000000000003";
const captureArtifactId = "00000000-0000-4000-8000-000000000004";
const fileArtifactId = "00000000-0000-4000-8000-000000000005";
const pk = `CANDIDATE#${candidateId}`;
const sk = `PROVIDER_INPUTS_ATTEMPT#${runId}#${attestationId}`;
const now = 1_800_000_000;

function fixture() {
  const attempt = { pk, sk, candidateId, runId, attestationId,
    captureArtifactId, fileArtifactId, state: "pending", expiresAtEpoch: now - 1,
    approvalRecoveryPk: "PROVIDER_DUE", approvalRecoveryDue: now - 1,
    recoveryPass: 0 };
  const rows = new Map<string, Record<string, unknown>>([[sk, attempt]]);
  const commands: unknown[] = [];
  const send = vi.fn(async (command: unknown): Promise<unknown> => {
    commands.push(command);
    if (command instanceof QueryCommand) return { Items: [{ pk, sk }] };
    if (command instanceof GetCommand) return {
      Item: rows.get(String(command.input.Key?.sk)) };
    if (command instanceof UpdateCommand) {
      const row = rows.get(String(command.input.Key?.sk));
      if (!row) throw Object.assign(new Error("missing"), {
        name: "ConditionalCheckFailedException" });
      if (command.input.UpdateExpression?.includes("recoveryLeaseToken=:token")) {
        if (row.state !== "pending" && row.state !== "reconciling") {
          throw Object.assign(new Error("committed"), {
            name: "ConditionalCheckFailedException" });
        }
        row.state = "reconciling";
        row.recoveryLeaseToken = command.input.ExpressionAttributeValues?.[":token"];
      } else if (command.input.UpdateExpression?.includes("REMOVE approvalRecoveryPk")) {
        row.state = command.input.ExpressionAttributeValues?.[":final"];
        delete row.approvalRecoveryPk;
      } else {
        row.recoveryPass = command.input.ExpressionAttributeValues?.[":pass"];
      }
      return {};
    }
    throw new Error("Unexpected command");
  });
  const objects = { purgeVersions: vi.fn(async (_key: string, _exact: true) => {}) };
  const db = { send } as never;
  return { attempt, rows, commands, objects,
    queue: new DynamoProviderOrphanQueue(db, "openapply-staging-run-ledger"),
    reconciler: new DynamoProviderOrphanReconciler(db,
      "openapply-staging-run-ledger", objects) };
}

describe("provider material orphan recovery", () => {
  it("claims a due attempt before exact-key purge and schedules later sweeps", async () => {
    const f = fixture();
    const result = await recoverProviderOrphans(f.queue, f.reconciler, now);
    expect(result).toMatchObject({ due: 1, claimed: 1, purged: 1, failed: 0 });
    expect(f.objects.purgeVersions.mock.calls).toEqual([
      [providerInputsObjectKey(candidateId, runId, captureArtifactId), true],
      [verifiedJobPdfObjectKey(candidateId, runId, fileArtifactId), true],
    ]);
    const claim = f.commands.find(command => command instanceof UpdateCommand
      && command.input.UpdateExpression?.includes("recoveryLeaseToken=:token")) as UpdateCommand;
    expect(claim.input.ConditionExpression).toContain("#state=:pending OR #state=:reconciling");
    expect(f.rows.get(sk)?.recoveryPass).toBe(1);
  });

  it("preserves a committed exact attestation and never deletes its objects", async () => {
    const f = fixture();
    f.rows.set(`PROVIDER_INPUTS_CURRENT#${runId}`, { attestationId });
    f.rows.set(`PROVIDER_INPUTS#${runId}#${attestationId}`,
      { captureArtifactId, fileArtifactId });
    const result = await recoverProviderOrphans(f.queue, f.reconciler, now);
    expect(result).toMatchObject({ preserved: 1, purged: 0, failed: 0 });
    expect(f.objects.purgeVersions).not.toHaveBeenCalled();
    expect(f.rows.get(sk)?.state).toBe("committed");
  });

  it("holds a partial pointer or mismatched attestation for repair", async () => {
    const f = fixture();
    f.rows.set(`PROVIDER_INPUTS_CURRENT#${runId}`, { attestationId });
    const result = await recoverProviderOrphans(f.queue, f.reconciler, now);
    expect(result).toMatchObject({ pending: 1, purged: 0, failed: 0 });
    expect(f.objects.purgeVersions).not.toHaveBeenCalled();
    const malformed = fixture();
    malformed.rows.set(`PROVIDER_INPUTS_CURRENT#${runId}`,
      { attestationId: "malformed" });
    const second = await recoverProviderOrphans(malformed.queue,
      malformed.reconciler, now);
    expect(second).toMatchObject({ pending: 1, purged: 0 });
    expect(malformed.objects.purgeVersions).not.toHaveBeenCalled();
  });

  it("never purges an object ID reused by another committed attestation", async () => {
    const f = fixture();
    const otherId = "00000000-0000-4000-8000-000000000006";
    f.rows.set(`PROVIDER_INPUTS_CURRENT#${runId}`, { attestationId: otherId });
    f.rows.set(`PROVIDER_INPUTS#${runId}#${otherId}`,
      { captureArtifactId, fileArtifactId });
    const result = await recoverProviderOrphans(f.queue, f.reconciler, now);
    expect(result).toMatchObject({ pending: 1, purged: 0 });
    expect(f.objects.purgeVersions).not.toHaveBeenCalled();
  });

  it("cannot claim after the writer atomically commits, or before expiry", async () => {
    const committed = fixture();
    committed.attempt.state = "committed";
    const first = await committed.queue.due(now);
    expect(first.rows).toEqual([]);
    expect(committed.objects.purgeVersions).not.toHaveBeenCalled();
    const early = fixture();
    early.attempt.approvalRecoveryDue = now + 5;
    const second = await early.queue.due(now);
    expect(second.rows).toEqual([]);
  });

  it("queries only one bounded due page per tick", async () => {
    const f = fixture();
    const page = await f.queue.due(now);
    expect(page.rows).toHaveLength(1);
    const query = f.commands.find(command => command instanceof QueryCommand) as QueryCommand;
    expect(query.input).toMatchObject({ IndexName: "ApprovalRecoveryDueIndex",
      Limit: 20, ExpressionAttributeValues: { ":pk": "PROVIDER_DUE", ":now": now } });
    expect(f.commands.filter(command => command instanceof QueryCommand)).toHaveLength(1);
  });

  it("quarantines a corrupt first due row and reaches a healthy later page", async () => {
    const good = fixture();
    const badSk = `PROVIDER_INPUTS_ATTEMPT#${runId}#00000000-0000-4000-8000-000000000099`;
    const bad: Record<string, unknown> = { ...good.attempt, sk: badSk,
      attestationId: "broken" };
    let quarantined = false;
    const queries: QueryCommand[] = [];
    const updates: UpdateCommand[] = [];
    const db = { send: vi.fn(async (command: unknown): Promise<unknown> => {
      if (command instanceof QueryCommand) {
        queries.push(command);
        if (!quarantined && !command.input.ExclusiveStartKey) return {
          Items: [{ pk, sk: badSk }], LastEvaluatedKey: { pk, sk: badSk } };
        return { Items: [{ pk, sk }] };
      }
      if (command instanceof GetCommand) return {
        Item: command.input.Key?.sk === badSk ? bad : good.rows.get(sk) };
      if (command instanceof UpdateCommand) {
        updates.push(command);
        if (command.input.Key?.sk !== badSk) throw new Error("Unexpected update");
        quarantined = true;
        delete bad.approvalRecoveryPk;
        delete bad.approvalRecoveryDue;
        return {};
      }
      throw new Error("Unexpected command");
    }) } as never;
    const queue = new DynamoProviderOrphanQueue(db, "openapply-staging-run-ledger");
    const first = await queue.due(now);
    expect(first).toMatchObject({ rows: [good.attempt], quarantined: 1,
      invalid: 0, hasMoreDue: false });
    expect(queries).toHaveLength(2);
    expect(queries[1]?.input.ExclusiveStartKey).toEqual({ pk, sk: badSk });
    expect(updates[0]?.input.UpdateExpression).toContain("REMOVE approvalRecoveryPk");
    expect(updates[0]?.input.ConditionExpression).toContain("approvalRecoveryDue=:due");
    expect(good.objects.purgeVersions).not.toHaveBeenCalled();
    const second = await queue.due(now);
    expect(second).toMatchObject({ rows: [good.attempt], quarantined: 0 });
  });
});

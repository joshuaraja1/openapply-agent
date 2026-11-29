import { randomUUID } from "node:crypto";
import { QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const dueRow = z.object({
  pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid, promptId: uuid,
  artifactId: uuid, approvalRecoveryPk: z.literal("DUE"),
  approvalRecoveryDue: z.number().int().positive(),
  recoveryPass: z.number().int().min(0).max(3),
});
const MAX_BATCH = 25;
const LEASE_SECONDS = 120;
const NEXT_DELAY_SECONDS = [3600, 6 * 3600, 24 * 3600] as const;

export interface ApprovalArtifactReconciler {
  reconcileApprovalArtifact(candidateId: string, runId: string, promptId: string):
    Promise<"none" | "pending" | "preserved" | "purged">;
}

/** The shared ledger must have a sparse ApprovalRecoveryDueIndex on
 * approvalRecoveryPk (S), approvalRecoveryDue (N), with the five identity and
 * retry attributes projected. No scans. */
export class DynamoApprovalRecoveryQueue {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string) {
    if (table !== "openapply-staging-run-ledger") throw new Error("Invalid approval recovery ledger");
  }

  async due(nowEpoch: number, limit = MAX_BATCH) {
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch <= 0
      || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH) {
      throw new Error("Invalid approval recovery window");
    }
    const page = await this.db.send(new QueryCommand({ TableName: this.table,
      IndexName: "ApprovalRecoveryDueIndex",
      KeyConditionExpression: "approvalRecoveryPk=:pk AND approvalRecoveryDue<=:now",
      ExpressionAttributeValues: { ":pk": "DUE", ":now": nowEpoch }, Limit: limit }));
    const rows = (page.Items ?? []).map(item => {
      const row = dueRow.parse(item);
      if (row.pk !== `CANDIDATE#${row.candidateId}`
        || row.sk !== `QUESTION_APPROVAL_ATTEMPT#${row.runId}#${row.promptId}`) {
        throw new Error("Approval recovery row identity mismatch");
      }
      return row;
    });
    return { rows, hasMoreDue: !!page.LastEvaluatedKey,
      oldestOverdueSeconds: rows.length ? Math.max(0, nowEpoch - rows[0]!.approvalRecoveryDue) : 0 };
  }

  async claim(row: z.infer<typeof dueRow>, nowEpoch: number): Promise<string | undefined> {
    const token = randomUUID();
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: row.sk },
        UpdateExpression: "SET approvalRecoveryDue=:lease, recoveryLeaseToken=:token",
        ConditionExpression: "approvalRecoveryPk=:pk AND approvalRecoveryDue=:due AND artifactId=:artifact AND recoveryPass=:pass",
        ExpressionAttributeValues: { ":pk": "DUE", ":due": row.approvalRecoveryDue,
          ":lease": nowEpoch + LEASE_SECONDS, ":token": token,
          ":artifact": row.artifactId, ":pass": row.recoveryPass } }));
      return token;
    } catch (error) {
      if ((error as { name?: string })?.name === "ConditionalCheckFailedException") return undefined;
      throw error;
    }
  }

  async finish(row: z.infer<typeof dueRow>, token: string, nowEpoch: number,
    outcome: "none" | "pending" | "preserved" | "purged") {
    // A preserved answer has a durable active approval row. Deleted attempts
    // are already gone. Purged objects get three later sweeps for late S3 writes.
    const final = outcome === "none" || outcome === "preserved"
      || (outcome === "purged" && row.recoveryPass === 3);
    const nextPass = outcome === "purged" ? row.recoveryPass + 1 : row.recoveryPass;
    const delay = outcome === "pending" ? LEASE_SECONDS
      : NEXT_DELAY_SECONDS[row.recoveryPass] ?? LEASE_SECONDS;
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: row.sk },
        UpdateExpression: final
          ? "REMOVE approvalRecoveryPk, approvalRecoveryDue, recoveryLeaseToken"
          : "SET approvalRecoveryDue=:next, recoveryPass=:nextPass REMOVE recoveryLeaseToken",
        ConditionExpression: "recoveryLeaseToken=:token AND artifactId=:artifact",
        ExpressionAttributeValues: { ":token": token, ":artifact": row.artifactId,
          ...(final ? {} : { ":next": nowEpoch + delay, ":nextPass": nextPass }) } }));
    } catch (error) {
      if ((error as { name?: string })?.name !== "ConditionalCheckFailedException") throw error;
    }
  }
}

/** Aggregate counts only. One bounded page per tick; a failed item retains
 * its leased due time and is retried on a later tick. */
export async function recoverApprovalArtifacts(queue: DynamoApprovalRecoveryQueue,
  reconciler: ApprovalArtifactReconciler, nowEpoch: number) {
  const { rows, hasMoreDue, oldestOverdueSeconds } = await queue.due(nowEpoch);
  const counts = { due: rows.length, claimed: 0, skipped: 0, preserved: 0,
    purged: 0, pending: 0, none: 0, failed: 0,
    hasMoreDue, oldestOverdueSeconds };
  for (const row of rows) {
    const token = await queue.claim(row, nowEpoch);
    if (!token) { counts.skipped++; continue; }
    counts.claimed++;
    try {
      const outcome = await reconciler.reconcileApprovalArtifact(
        row.candidateId, row.runId, row.promptId);
      await queue.finish(row, token, nowEpoch, outcome);
      counts[outcome]++;
    } catch {
      counts.failed++;
      // The lease expires; do not log identifiers, answer text or storage keys.
    }
  }
  return counts;
}

/** CloudWatch Embedded Metric Format with no tenant or object dimensions. */
export function approvalRecoveryMetricEvent(result: Awaited<ReturnType<typeof recoverApprovalArtifacts>>,
  nowEpoch: number) {
  return {
    _aws: { Timestamp: nowEpoch * 1000, CloudWatchMetrics: [{
      Namespace: "OpenApply/Staging", Dimensions: [[]], Metrics: [
        { Name: "ApprovalRecoveryDue", Unit: "Count" },
        { Name: "ApprovalRecoveryHasMoreDue", Unit: "Count" },
        { Name: "ApprovalRecoveryOldestOverdueSeconds", Unit: "Seconds" },
        { Name: "ApprovalRecoveryFailed", Unit: "Count" },
      ],
    }] },
    ApprovalRecoveryDue: result.due,
    ApprovalRecoveryHasMoreDue: result.hasMoreDue ? 1 : 0,
    ApprovalRecoveryOldestOverdueSeconds: result.oldestOverdueSeconds,
    ApprovalRecoveryFailed: result.failed,
  };
}

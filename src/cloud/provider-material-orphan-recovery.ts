import { randomUUID } from "node:crypto";
import { GetCommand, QueryCommand, UpdateCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { providerInputsObjectKey, verifiedJobPdfObjectKey } from "./candidate-vault.js";
import { providerAttemptKey, PROVIDER_RECOVERY_PARTITION } from "./provider-material-attempt.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const attemptSchema = z.object({ pk: z.string(), sk: z.string(),
  candidateId: uuid, runId: uuid, attestationId: uuid,
  captureArtifactId: uuid, fileArtifactId: uuid.optional(),
  state: z.enum(["pending", "reconciling", "committed", "purged"]),
  expiresAtEpoch: z.number().int().positive(),
  approvalRecoveryPk: z.literal(PROVIDER_RECOVERY_PARTITION).optional(),
  approvalRecoveryDue: z.number().int().positive().optional(),
  recoveryPass: z.number().int().min(0).max(3),
  recoveryLeaseToken: uuid.optional() });
type Attempt = z.infer<typeof attemptSchema>;
const MAX_BATCH = 20;
const MAX_PAGES = 3;
const LEASE_SECONDS = 120;
const LATE_SWEEP_SECONDS = [3600, 6 * 3600, 24 * 3600] as const;

function exactAttempt(row: Attempt): boolean {
  const key = providerAttemptKey(row.candidateId, row.runId, row.attestationId);
  return row.pk === key.pk && row.sk === key.sk;
}

/** Sparse due partition on the existing ApprovalRecoveryDueIndex. Querying the
 * GSI only locates keys; every decision uses a strongly consistent base read. */
export class DynamoProviderOrphanQueue {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string) {
    if (table !== "openapply-staging-run-ledger") throw new Error("Invalid provider recovery ledger");
  }

  private async quarantine(key: { pk: string; sk: string },
    item: { approvalRecoveryDue?: unknown; approvalRecoveryPk?: unknown },
    nowEpoch: number): Promise<boolean> {
    const due = item.approvalRecoveryDue;
    if (item.approvalRecoveryPk !== PROVIDER_RECOVERY_PARTITION
      || typeof due !== "number" || !Number.isSafeInteger(due)
      || due <= 0 || due > nowEpoch) return false;
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table,
        Key: key,
        UpdateExpression: "SET providerRecoveryQuarantinedAt=:now REMOVE approvalRecoveryPk, approvalRecoveryDue",
        ConditionExpression: "approvalRecoveryPk=:pk AND approvalRecoveryDue=:due AND attribute_not_exists(providerRecoveryQuarantinedAt)",
        ExpressionAttributeValues: { ":pk": PROVIDER_RECOVERY_PARTITION,
          ":due": due, ":now": nowEpoch } }));
      return true;
    } catch (error) {
      if ((error as { name?: string })?.name === "ConditionalCheckFailedException") return false;
      throw error;
    }
  }

  async due(nowEpoch: number, limit = MAX_BATCH) {
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch <= 0
      || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH) {
      throw new Error("Invalid provider recovery window");
    }
    const rows: Attempt[] = [];
    let quarantined = 0;
    let invalid = 0;
    let cursor: Record<string, unknown> | undefined;
    for (let pageNumber = 0; pageNumber < MAX_PAGES && rows.length < limit; pageNumber++) {
      const page = await this.db.send(new QueryCommand({ TableName: this.table,
        IndexName: "ApprovalRecoveryDueIndex", ExclusiveStartKey: cursor,
        KeyConditionExpression: "approvalRecoveryPk=:pk AND approvalRecoveryDue<=:now",
        ExpressionAttributeValues: { ":pk": PROVIDER_RECOVERY_PARTITION,
          ":now": nowEpoch }, Limit: Math.min(MAX_BATCH, limit - rows.length) }));
      for (const projected of page.Items ?? []) {
        if (typeof projected.pk !== "string" || typeof projected.sk !== "string") {
          invalid++; // DynamoDB primary keys are normally always projected.
          continue;
        }
        const strong = await this.db.send(new GetCommand({ TableName: this.table,
          Key: { pk: projected.pk, sk: projected.sk }, ConsistentRead: true }));
        if (!strong.Item) continue; // Eventual GSI entry after candidate deletion.
        const parsed = attemptSchema.safeParse(strong.Item);
        if (!parsed.success || !exactAttempt(parsed.data)) {
          // An invalid attempt must never reach S3 deletion. Remove only its due
          // index entry so it cannot starve healthy rows on every scheduler tick.
          // The row and its artifacts remain for explicit operator repair.
          if (await this.quarantine({ pk: projected.pk, sk: projected.sk },
            strong.Item, nowEpoch)) quarantined++;
          else invalid++;
          continue;
        }
        const row = parsed.data;
        if (row.approvalRecoveryPk !== PROVIDER_RECOVERY_PARTITION
          || !row.approvalRecoveryDue || row.approvalRecoveryDue > nowEpoch) continue;
        if (!["pending", "reconciling"].includes(row.state)) {
          if (await this.quarantine({ pk: row.pk, sk: row.sk }, row, nowEpoch)) quarantined++;
          else invalid++;
          continue;
        }
        rows.push(row);
      }
      cursor = page.LastEvaluatedKey;
      if (!cursor) break;
    }
    return { rows, quarantined, invalid, hasMoreDue: !!cursor };
  }

  async claim(row: Attempt, nowEpoch: number): Promise<string | undefined> {
    if (!exactAttempt(row) || !Number.isSafeInteger(nowEpoch) || nowEpoch <= 0) {
      throw new Error("Provider attempt claim is invalid");
    }
    const token = randomUUID();
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: row.sk },
        UpdateExpression: "SET #state=:reconciling, approvalRecoveryDue=:lease, recoveryLeaseToken=:token",
        ConditionExpression: "approvalRecoveryPk=:pk AND approvalRecoveryDue=:due AND (#state=:pending OR #state=:reconciling) AND candidateId=:candidate AND runId=:run AND attestationId=:attestation AND captureArtifactId=:capture AND recoveryPass=:pass AND expiresAtEpoch<=:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":pk": PROVIDER_RECOVERY_PARTITION,
          ":due": row.approvalRecoveryDue, ":pending": "pending",
          ":reconciling": "reconciling", ":candidate": row.candidateId,
          ":run": row.runId, ":attestation": row.attestationId,
          ":capture": row.captureArtifactId, ":pass": row.recoveryPass,
          ":now": nowEpoch, ":lease": nowEpoch + LEASE_SECONDS,
          ":token": token } }));
      return token;
    } catch (error) {
      if ((error as { name?: string })?.name === "ConditionalCheckFailedException") return undefined;
      throw error;
    }
  }

  async finish(row: Attempt, token: string, nowEpoch: number,
    outcome: "preserved" | "purged" | "pending") {
    uuid.parse(token);
    const final = outcome === "preserved" || (outcome === "purged" && row.recoveryPass === 3);
    const nextPass = outcome === "purged" ? Math.min(3, row.recoveryPass + 1)
      : row.recoveryPass;
    const next = nowEpoch + (outcome === "pending" ? LEASE_SECONDS
      : LATE_SWEEP_SECONDS[row.recoveryPass] ?? LEASE_SECONDS);
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: row.sk },
        UpdateExpression: final
          ? "SET #state=:final REMOVE approvalRecoveryPk, approvalRecoveryDue, recoveryLeaseToken"
          : "SET approvalRecoveryDue=:next, recoveryPass=:pass REMOVE recoveryLeaseToken",
        ConditionExpression: "#state=:reconciling AND recoveryLeaseToken=:token AND captureArtifactId=:capture",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":reconciling": "reconciling",
          ":token": token, ":capture": row.captureArtifactId,
          ...(final ? { ":final": outcome === "preserved" ? "committed" : "purged" }
            : { ":next": next, ":pass": nextPass }) } }));
    } catch (error) {
      if ((error as { name?: string })?.name !== "ConditionalCheckFailedException") throw error;
    }
  }
}

export interface ProviderOrphanObjectStore {
  purgeVersions(key: string, exactKey: true): Promise<void>;
}

/** A claimed attempt cannot subsequently commit. Strongly check both the
 * immutable attestation and its current pointer before deleting exact keys. */
export class DynamoProviderOrphanReconciler {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string,
    private readonly objects: ProviderOrphanObjectStore) {
    if (table !== "openapply-staging-run-ledger") throw new Error("Invalid provider recovery ledger");
  }

  async reconcile(row: Attempt, token: string): Promise<"preserved" | "purged" | "pending"> {
    uuid.parse(token);
    if (!exactAttempt(row) || row.state !== "reconciling") {
      throw new Error("Provider recovery is not fenced");
    }
    const [attempt, pointer, committed] = await Promise.all([
      this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: row.sk }, ConsistentRead: true })),
      this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: `PROVIDER_INPUTS_CURRENT#${row.runId}` },
        ConsistentRead: true })),
      this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: `PROVIDER_INPUTS#${row.runId}#${row.attestationId}` },
        ConsistentRead: true })),
    ]);
    const current = attemptSchema.safeParse(attempt.Item);
    if (!current.success || current.data.state !== "reconciling"
      || current.data.recoveryLeaseToken !== token
      || current.data.captureArtifactId !== row.captureArtifactId
      || current.data.fileArtifactId !== row.fileArtifactId) return "pending";
    const pointerReferences = pointer.Item?.attestationId === row.attestationId;
    if (committed.Item) {
      if (committed.Item.captureArtifactId !== row.captureArtifactId
        || committed.Item.fileArtifactId !== row.fileArtifactId
        || !pointerReferences) return "pending"; // Inconsistent durable state needs repair.
      return "preserved";
    }
    if (pointerReferences) return "pending"; // Never delete a referenced object.
    // A second attempt cannot reuse an object ID belonging to the current
    // attestation, even if its own attestation ID differs.
    const otherId = uuid.safeParse(pointer.Item?.attestationId);
    if (pointer.Item && !otherId.success) return "pending";
    if (otherId.success) {
      const other = await this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk: row.pk, sk: `PROVIDER_INPUTS#${row.runId}#${otherId.data}` },
        ConsistentRead: true }));
      if (!other.Item) return "pending"; // Partial pointer needs repair.
      if (other.Item.captureArtifactId === row.captureArtifactId
        || (row.fileArtifactId && other.Item.fileArtifactId === row.fileArtifactId)) {
        return "pending";
      }
    }
    await this.objects.purgeVersions(providerInputsObjectKey(row.candidateId,
      row.runId, row.captureArtifactId), true);
    if (row.fileArtifactId) await this.objects.purgeVersions(
      verifiedJobPdfObjectKey(row.candidateId, row.runId, row.fileArtifactId), true);
    return "purged";
  }
}

/** One bounded page per tick. Failed items retain their lease and retry. */
export async function recoverProviderOrphans(queue: DynamoProviderOrphanQueue,
  reconciler: DynamoProviderOrphanReconciler, nowEpoch: number) {
  const { rows, quarantined, invalid, hasMoreDue } = await queue.due(nowEpoch);
  const result = { due: rows.length, claimed: 0, preserved: 0, purged: 0,
    pending: 0, skipped: 0, failed: 0, quarantined, invalid, hasMoreDue };
  for (const row of rows) {
    const token = await queue.claim(row, nowEpoch);
    if (!token) { result.skipped++; continue; }
    result.claimed++;
    try {
      const outcome = await reconciler.reconcile({ ...row, state: "reconciling" }, token);
      await queue.finish(row, token, nowEpoch, outcome);
      result[outcome]++;
    } catch {
      result.failed++;
    }
  }
  return result;
}

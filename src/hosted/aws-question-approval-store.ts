import { createHash, randomUUID } from "node:crypto";
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { CandidateVault } from "../cloud/candidate-vault.js";
import { requireHostedAccess } from "./entitlement.js";
import { entitlementStateKey } from "./entitlement-state.js";
import type { DynamoCandidatePlanStatus } from "./aws-plan-status.js";
import { runConsentKey } from "../cloud/durable-journal.js";
import type { QuestionApprovalPorts, StoredQuestionApproval } from "./question-approval.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const recordSchema = z.strictObject({
  candidateId: uuid, subjectId: z.string().min(1), runId: uuid, promptId: uuid,
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  formFingerprint: digest, questionFingerprint: digest, answerSha256: digest,
  consentVersion: z.number().int().positive(), leaseToken: uuid, useScope: z.literal("this-run-only"),
  version: z.literal(1), createdAtEpoch: z.number().int().positive(),
});
const rowSchema = recordSchema.extend({
  pk: z.string(), sk: z.string(), state: z.enum(["active", "revoked"]),
  answerArtifactId: uuid, version: z.number().int().positive(),
});
const attemptSchema = z.strictObject({
  pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid, promptId: uuid,
  artifactId: uuid, state: z.enum(["pending", "reconciling"]),
  expiresAtEpoch: z.number().int().positive(),
  approvalRecoveryPk: z.literal("DUE").optional(),
  approvalRecoveryDue: z.number().int().positive().optional(),
  recoveryPass: z.number().int().nonnegative().optional(),
  recoveryLeaseToken: uuid.optional(),
});
const ATTEMPT_SECONDS = 15 * 60;
const tombstoneSchema = z.object({ pk: z.string(), sk: z.string(),
  candidateId: uuid, runId: uuid, promptId: uuid,
  state: z.literal("revoked"), version: z.number().int().positive(),
  answerArtifactId: uuid.optional() });

function conditional(error: unknown): boolean {
  const value = error as { name?: string; CancellationReasons?: { Code?: string }[] } | null;
  if (value?.name === "ConditionalCheckFailedException") return true;
  return value?.name === "TransactionCanceledException"
    && value.CancellationReasons?.some(reason => reason.Code === "ConditionalCheckFailed") === true;
}

/** DynamoDB cancellation reasons follow TransactItems order. An identical
 * retry is safe to report only when the approval Put was the sole failed
 * condition; a revoked consent, changed run, expired prompt, or deletion must
 * fail closed even if an older identical approval row still exists. */
function approvalPutCollisionOnly(error: unknown): boolean {
  const value = error as { name?: string; CancellationReasons?: { Code?: string }[] } | null;
  const reasons = value?.CancellationReasons;
  return value?.name === "TransactionCanceledException" && reasons?.length === 10
    && reasons.slice(0, 9).every(reason => reason.Code === "None")
    && reasons[9]?.Code === "ConditionalCheckFailed";
}

function keys(candidateId: string, runId: string, promptId: string) {
  const pk = `CANDIDATE#${uuid.parse(candidateId)}`;
  return { pk, sk: `QUESTION_APPROVAL#${uuid.parse(runId)}#${uuid.parse(promptId)}` };
}

function attemptKey(candidateId: string, runId: string, promptId: string) {
  const key = keys(candidateId, runId, promptId);
  return { pk: key.pk, sk: `QUESTION_APPROVAL_ATTEMPT#${uuid.parse(runId)}#${uuid.parse(promptId)}` };
}

/** Encrypted answer storage for a future trusted question-capture service.
 * No deployed route uses this class; it cannot create a prompt or authorize a send. */
export class DynamoQuestionApprovalStore implements Pick<QuestionApprovalPorts,
  "createApproval" | "revokeApproval"> {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string,
    private readonly vault: Pick<CandidateVault, "putQuestionApproval" | "deleteQuestionApproval">,
    private readonly paidRows: Pick<DynamoCandidatePlanStatus, "loadStablePaidRows">,
    private readonly entitlementTable: string,
    private readonly nowEpoch: () => number = () => Math.floor(Date.now() / 1000)) {
    if (!table || !entitlementTable) throw new Error("Question approval tables required");
  }

  async createApproval(input: StoredQuestionApproval, answerInput: Uint8Array):
    Promise<"created" | "identical" | "conflict"> {
    const record = recordSchema.parse(input);
    const answer = Buffer.from(answerInput);
    if (answer.byteLength === 0 || answer.byteLength > 8_000
      || createHash("sha256").update(answer).digest("hex") !== record.answerSha256) {
      answer.fill(0);
      throw new Error("Question approval answer mismatch");
    }
    const key = keys(record.candidateId, record.runId, record.promptId);
    const pendingKey = attemptKey(record.candidateId, record.runId, record.promptId);
    const artifactId = randomUUID();
    try {
      const startedAtEpoch = this.nowEpoch();
      if (!Number.isSafeInteger(startedAtEpoch) || startedAtEpoch < record.createdAtEpoch
        || startedAtEpoch > Number.MAX_SAFE_INTEGER - ATTEMPT_SECONDS) {
        throw new Error("Question approval clock unavailable");
      }
      try {
        await this.db.send(new PutCommand({ TableName: this.table,
          Item: { ...pendingKey, candidateId: record.candidateId, runId: record.runId,
            promptId: record.promptId, artifactId, state: "pending",
            expiresAtEpoch: startedAtEpoch + ATTEMPT_SECONDS,
            approvalRecoveryPk: "DUE", approvalRecoveryDue: startedAtEpoch + ATTEMPT_SECONDS,
            recoveryPass: 0 },
          ConditionExpression: "attribute_not_exists(pk)" }));
      } catch (error) {
        if (conditional(error)) throw new Error("Question approval already in progress");
        throw error;
      }
      await this.vault.putQuestionApproval(record.candidateId, artifactId, answer);
      let transactionAttempted = false;
      try {
        // Capture time here, after potentially slow S3/KMS writes. A prompt
        // that expires during encryption cannot pass this transaction.
        const transactionEpoch = this.nowEpoch();
        if (!Number.isSafeInteger(transactionEpoch)
          || transactionEpoch < record.createdAtEpoch) {
          throw new Error("Question approval clock unavailable");
        }
        const stable = await this.paidRows.loadStablePaidRows(record.subjectId);
        if (!stable) throw new Error("Current paid access unavailable");
        const access = requireHostedAccess(record.subjectId,
          stable.rows.filter(row => row.record.kind !== "free-grant")
          .map(row => row.record), new Date(transactionEpoch * 1000));
        if (access.kind === "free-grant") throw new Error("Current paid access unavailable");
        const exact = stable.rows.find(row => row.sk === `ENTITLEMENT#${access.kind}#${access.sourceId}`);
        if (!exact || exact.pk !== `SUBJECT#${record.subjectId}`) {
          throw new Error("Current paid access unavailable");
        }
        transactionAttempted = true;
        await this.db.send(new TransactWriteCommand({ TransactItems: [
          { ConditionCheck: { TableName: this.table,
            Key: { pk: key.pk, sk: "DELETED" },
            ConditionExpression: "attribute_not_exists(pk)" } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk: key.pk, sk: `RUN#${record.runId}` },
            ConditionExpression: "candidateId=:candidate AND subjectId=:subject AND runId=:run AND jobKey=:job AND consentVersion=:version",
            ExpressionAttributeValues: { ":candidate": record.candidateId,
              ":subject": record.subjectId, ":run": record.runId, ":job": record.jobKey,
              ":version": record.consentVersion } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk: key.pk, sk: runConsentKey(record.runId) },
            ConditionExpression: "runId=:run AND #version=:version AND #state=:granted AND #scope=:scope",
            ExpressionAttributeNames: { "#version": "version", "#state": "state",
              "#scope": "scope" },
            ExpressionAttributeValues: { ":run": record.runId,
              ":version": record.consentVersion, ":granted": "granted",
              ":scope": "apply-one-job" } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk: key.pk, sk: `DISPATCH#${record.runId}` },
            ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:human AND handoffStatus=:status AND handoffLeaseToken=:owner AND attribute_not_exists(reviewedRetryRunId) AND attribute_exists(handoffArtifactId) AND attribute_exists(handoffSha256)",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":candidate": record.candidateId,
              ":run": record.runId, ":human": "needs_human", ":status": "needs-human", ":owner": record.leaseToken } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk: key.pk, sk: record.jobKey },
            ConditionExpression: "attribute_not_exists(pk)" } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk: key.pk, sk: `QUESTION_PROMPT#${record.runId}#${record.promptId}` },
            ConditionExpression: "candidateId=:candidate AND runId=:run AND promptId=:prompt AND jobKey=:job AND formFingerprint=:form AND questionFingerprint=:question AND consentVersion=:version AND leaseToken=:owner AND #state=:human AND capturedAtEpoch<=:now AND expiresAtEpoch>:now",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":candidate": record.candidateId,
              ":run": record.runId, ":prompt": record.promptId,
              ":job": record.jobKey, ":form": record.formFingerprint,
              ":question": record.questionFingerprint,
              ":version": record.consentVersion, ":owner": record.leaseToken,
              ":human": "needs_human",
              ":now": transactionEpoch } } },
          { Delete: { TableName: this.table, Key: pendingKey,
            ConditionExpression: "artifactId=:artifact AND #state=:pending AND expiresAtEpoch>:now",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":artifact": artifactId,
              ":pending": "pending", ":now": transactionEpoch } } },
          { ConditionCheck: { TableName: this.entitlementTable,
            Key: { pk: exact.pk, sk: exact.sk },
            ConditionExpression: "attribute_exists(pk) AND #record=:record",
            ExpressionAttributeNames: { "#record": "record" },
            ExpressionAttributeValues: { ":record": exact.record } } },
          { ConditionCheck: { TableName: this.entitlementTable,
            Key: { pk: exact.pk, sk: entitlementStateKey },
            ConditionExpression: "revision=:revision",
            ExpressionAttributeValues: { ":revision": stable.revision } } },
          { Put: { TableName: this.table,
            Item: { ...key, ...record, state: "active", answerArtifactId: artifactId },
            ConditionExpression: "attribute_not_exists(pk)" } },
        ] }));
        return "created";
      } catch (error) {
        if (transactionAttempted && !conditional(error)) {
          // A network error after TransactWrite may mean it committed. The
          // pending row and object stay discoverable for reconciliation.
          throw error;
        }
        // A definite condition failure means the transaction did not commit.
        // Remove the private object before forgetting its durable pointer.
        await this.vault.deleteQuestionApproval(record.candidateId, artifactId);
        await this.db.send(new DeleteCommand({ TableName: this.table,
          Key: pendingKey, ConditionExpression: "artifactId=:artifact AND #state=:pending",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":artifact": artifactId, ":pending": "pending" } }));
        if (!conditional(error)) throw error;
        if (!approvalPutCollisionOnly(error)) {
          throw new Error("Question approval unavailable");
        }
        const existing = await this.db.send(new GetCommand({ TableName: this.table,
          Key: key, ConsistentRead: true }));
        const parsed = rowSchema.safeParse(existing.Item);
        if (parsed.success && parsed.data.pk === key.pk && parsed.data.sk === key.sk
          && parsed.data.state === "active" && parsed.data.version === 1
          && Object.entries(record).every(([field, value]) => field === "createdAtEpoch" ||
            (parsed.data as Record<string, unknown>)[field] === value)) {
          return "identical";
        }
        if (existing.Item) return "conflict";
        throw new Error("Question approval unavailable");
      }
    } finally { answer.fill(0); }
  }

  /** Recover a write whose Dynamo result was unknown. Call only from a
   * trusted scheduler after its 15-minute attempt deadline. Claiming the
   * attempt before inspecting the approval row prevents a late writer from
   * committing while its encrypted object is being considered for deletion.
   * The attempt stays as a tombstone: repeated sweeps remove an object that
   * might arrive late after an ambiguous S3 write. */
  async reconcileApprovalArtifact(candidateId: string, runId: string, promptId: string):
    Promise<"none" | "pending" | "preserved" | "purged"> {
    const key = keys(candidateId, runId, promptId);
    const pendingKey = attemptKey(candidateId, runId, promptId);
    const result = await this.db.send(new GetCommand({ TableName: this.table,
      Key: pendingKey, ConsistentRead: true }));
    if (!result.Item) return "none";
    const attempt = attemptSchema.parse(result.Item);
    if (attempt.pk !== pendingKey.pk || attempt.sk !== pendingKey.sk
      || attempt.candidateId !== candidateId || attempt.runId !== runId
      || attempt.promptId !== promptId) throw new Error("Question approval attempt identity mismatch");
    const now = this.nowEpoch();
    if (!Number.isSafeInteger(now)) throw new Error("Question approval clock unavailable");
    if (attempt.state === "pending") {
      if (attempt.expiresAtEpoch > now) return "pending";
      try {
        await this.db.send(new UpdateCommand({ TableName: this.table, Key: pendingKey,
          UpdateExpression: "SET #state=:reconciling",
          ConditionExpression: "artifactId=:artifact AND #state=:pending AND expiresAtEpoch<=:now",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":artifact": attempt.artifactId,
            ":pending": "pending", ":reconciling": "reconciling", ":now": now } }));
      } catch (error) {
        if (!conditional(error)) throw error;
        const latest = await this.db.send(new GetCommand({ TableName: this.table,
          Key: pendingKey, ConsistentRead: true }));
        if (!latest.Item) return "none";
        const parsed = attemptSchema.parse(latest.Item);
        if (parsed.artifactId !== attempt.artifactId || parsed.state !== "reconciling") {
          return "pending";
        }
      }
    }
    const approval = await this.db.send(new GetCommand({ TableName: this.table,
      Key: key, ConsistentRead: true }));
    let preserve = false;
    if (approval.Item) {
      const activeRow = rowSchema.safeParse(approval.Item);
      const revokedRow = tombstoneSchema.safeParse(approval.Item);
      const row = activeRow.success ? activeRow.data
        : revokedRow.success ? revokedRow.data : undefined;
      if (!row || row.pk !== key.pk || row.sk !== key.sk
        || row.candidateId !== candidateId || row.runId !== runId
        || row.promptId !== promptId) {
        throw new Error("Question approval row identity mismatch");
      }
      preserve = activeRow.success && activeRow.data.state === "active"
        && activeRow.data.answerArtifactId === attempt.artifactId;
    }
    if (!preserve) await this.vault.deleteQuestionApproval(candidateId, attempt.artifactId);
    return preserve ? "preserved" : "purged";
  }

  async revokeApproval(candidateId: string, runId: string, promptId: string): Promise<boolean> {
    const key = keys(candidateId, runId, promptId);
    let row;
    try {
      const result = await this.db.send(new UpdateCommand({ TableName: this.table,
        Key: key,
        // A DELETE racing ahead of an in-flight create must leave a permanent
        // tombstone. The create-only Put will then fail instead of resurrecting
        // an answer the job seeker just revoked.
        UpdateExpression: "SET #state=:revoked, #version=if_not_exists(#version,:zero)+:one, candidateId=if_not_exists(candidateId,:candidate), runId=if_not_exists(runId,:run), promptId=if_not_exists(promptId,:prompt)",
        ConditionExpression: "attribute_not_exists(pk) OR (candidateId=:candidate AND runId=:run AND promptId=:prompt AND #state=:active)",
        ExpressionAttributeNames: { "#state": "state", "#version": "version" },
        ExpressionAttributeValues: { ":revoked": "revoked", ":active": "active",
          ":zero": 0, ":one": 1,
          ":candidate": candidateId, ":run": runId, ":prompt": promptId },
        ReturnValues: "ALL_NEW" }));
      row = result.Attributes;
    } catch (error) {
      if (!conditional(error)) throw error;
      const existing = await this.db.send(new GetCommand({ TableName: this.table,
        Key: key, ConsistentRead: true }));
      row = existing.Item;
    }
    const parsed = tombstoneSchema.safeParse(row);
    if (!parsed.success || parsed.data.pk !== key.pk || parsed.data.sk !== key.sk
      || parsed.data.candidateId !== candidateId || parsed.data.runId !== runId
      || parsed.data.promptId !== promptId
      || parsed.data.state !== "revoked") return false;
    if (parsed.data.answerArtifactId) {
      await this.vault.deleteQuestionApproval(candidateId, parsed.data.answerArtifactId);
    }
    return true;
  }
}

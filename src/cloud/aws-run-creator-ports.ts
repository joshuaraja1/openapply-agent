import { HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { artifactObjectKey } from "./candidate-vault.js";
import { officialJobKey, runConsentKey } from "./durable-journal.js";
import { RunConflictError, RunInputsUnavailableError,
  type TrustedRunRecord, type VerifiedCandidateProfile, type VerifiedOfficialLead } from "./hosted-run-creator.js";

const uuid = z.uuid();
const jobPart = z.string().trim().min(1).max(200);
const leadSchema = z.object({ pk: z.string(), sk: z.literal("VERIFIED"),
  status: z.literal("open"), leadId: uuid,
  job: z.object({ provider: jobPart, employerId: jobPart, requisitionId: jobPart }),
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), canonicalUrl: z.url(),
  embeddedApplicationUrl: z.url().optional(),
  expiresAt: z.number().int().positive() });
const profileSchema = z.object({ pk: z.string(), sk: z.string().startsWith("PROFILE#"),
  status: z.literal("verified"), candidateId: uuid, artifactId: uuid,
  subjectId: z.string().min(1).max(160), applicationProfileReady: z.literal(true) });
const runSchema = z.object({ pk: z.string(), sk: z.string().startsWith("RUN#"),
  candidateId: uuid, runId: uuid, subjectId: z.string(), leadId: uuid,
  job: leadSchema.shape.job, jobKey: z.string(), profileArtifactId: uuid,
  reviewedFromRunId: uuid.optional(),
  recoveredFromRunId: uuid.optional(),
  consentVersion: z.literal(1), policyVersion: z.literal("v1"), createdAt: z.string() });
const consentSchema = z.object({ pk: z.string(), sk: z.string().startsWith("CONSENT#"),
  runId: uuid, version: z.literal(1), state: z.literal("granted"),
  scope: z.literal("apply-one-job"), policyVersion: z.literal("v1") });

function conditional(error: unknown): boolean {
  const value = error as { name?: string; CancellationReasons?: { Code?: string }[] } | null;
  return value?.name === "ConditionalCheckFailedException"
    || (value?.name === "TransactionCanceledException"
      && value.CancellationReasons?.some(reason => reason.Code === "ConditionalCheckFailed") === true);
}

/** Trusted writers must first create VERIFIED lead and PROFILE marker rows.
 * This service does not infer either from the browser's request. */
export class DynamoTrustedRunCreator {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly s3: Pick<S3Client, "send">,
    private readonly table: string, private readonly bucket: string) {
    if (!table || !bucket) throw new Error("Run creator storage is required");
  }

  async loadLead(leadId: string): Promise<VerifiedOfficialLead | undefined> {
    const id = uuid.parse(leadId).toLowerCase();
    const key = { pk: `LEAD#${id}`, sk: "VERIFIED" };
    const result = await this.db.send(new GetCommand({ TableName: this.table,
      Key: key, ConsistentRead: true }));
    if (!result.Item || result.Item.embeddedApplicationUrl !== undefined) return undefined;
    const parsed = leadSchema.safeParse(result.Item);
    if (!parsed.success) return undefined;
    const row = parsed.data;
    if (row.pk !== key.pk || row.leadId !== id || row.jobKey !== officialJobKey(row.job)) return undefined;
    return row;
  }

  async loadProfile(candidateId: string, artifactId: string): Promise<VerifiedCandidateProfile | undefined> {
    const key = { pk: `CANDIDATE#${uuid.parse(candidateId).toLowerCase()}`,
      sk: `PROFILE#${uuid.parse(artifactId).toLowerCase()}` };
    const result = await this.db.send(new GetCommand({ TableName: this.table,
      Key: key, ConsistentRead: true }));
    if (!result.Item) return undefined;
    const parsed = profileSchema.safeParse(result.Item);
    if (!parsed.success) return undefined;
    const row = parsed.data;
    if (row.pk !== key.pk || row.sk !== key.sk) return undefined;
    return row;
  }

  async loadCrashedRun(candidateId: string, runId: string): Promise<{
    candidateId: string; runId: string; subjectId: string; leadId: string;
    profileArtifactId: string; job: VerifiedOfficialLead["job"];
  }> {
    const id = uuid.parse(candidateId).toLowerCase();
    const run = uuid.parse(runId).toLowerCase();
    const key = { pk: `CANDIDATE#${id}`, sk: `RUN#${run}` };
    const raw = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: key, ConsistentRead: true }))).Item;
    const result = runSchema.safeParse(raw);
    if (!result.success) throw new RunInputsUnavailableError("Crashed run unavailable");
    const parsed = result.data;
    if (parsed.pk !== key.pk || parsed.sk !== key.sk
      || parsed.candidateId !== id || parsed.runId !== run
      || parsed.jobKey !== officialJobKey(parsed.job)) {
      throw new RunInputsUnavailableError("Crashed run unavailable");
    }
    return parsed;
  }

  async profileObjectExists(candidateId: string, artifactId: string): Promise<boolean> {
    try {
      const result = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket,
        Key: artifactObjectKey(candidateId, artifactId) }));
      return result.ContentType === "application/vnd.openapply.encrypted+json";
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === "NotFound" || name === "NoSuchKey") return false;
      throw error;
    }
  }

  async createOrGet(record: TrustedRunRecord, lead: VerifiedOfficialLead,
    nowEpoch: number, reviewedFrom?: { blockedRunId: string;
      oldProfileArtifactId: string }, crashFrom?: { crashedRunId: string;
      profileArtifactId: string }): Promise<"created" | "existing"> {
    if (reviewedFrom && crashFrom) throw new Error("Conflicting retry sources");
    const pk = `CANDIDATE#${uuid.parse(record.candidateId).toLowerCase()}`;
    const runKey = { pk, sk: `RUN#${record.runId}` };
    const consentKey = { pk, sk: runConsentKey(record.runId) };
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: this.table,
          Key: { pk: `LEAD#${lead.leadId}`, sk: "VERIFIED" },
          ConditionExpression: "#status = :open AND expiresAt > :now AND jobKey = :jobKey AND attribute_not_exists(embeddedApplicationUrl)",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":open": "open", ":now": nowEpoch,
            ":jobKey": record.jobKey } } },
        { ConditionCheck: { TableName: this.table,
          Key: { pk, sk: `PROFILE#${record.profileArtifactId}` },
          ConditionExpression: "#status = :verified AND subjectId = :subject AND candidateId = :candidate AND artifactId = :artifact AND applicationProfileReady = :ready",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":verified": "verified", ":subject": record.subjectId,
            ":candidate": record.candidateId, ":artifact": record.profileArtifactId,
            ":ready": true } } },
        ...(reviewedFrom ? [
          { Update: { TableName: this.table,
            Key: { pk, sk: `DISPATCH#${uuid.parse(reviewedFrom.blockedRunId)}` },
            UpdateExpression: "SET reviewedRetryRunId=:newRun REMOVE gsi1pk, gsi1sk",
            ConditionExpression: "#state=:human AND attribute_exists(handoffArtifactId) AND attribute_exists(handoffSha256) AND (attribute_not_exists(reviewedRetryRunId) OR reviewedRetryRunId=:newRun)",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":human": "needs_human", ":newRun": record.runId } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: `RUN#${uuid.parse(reviewedFrom.blockedRunId)}` },
            ConditionExpression: "subjectId=:subject AND leadId=:lead AND profileArtifactId=:old AND jobKey=:jobKey",
            ExpressionAttributeValues: { ":subject": record.subjectId, ":lead": record.leadId,
              ":old": uuid.parse(reviewedFrom.oldProfileArtifactId), ":jobKey": record.jobKey } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: runConsentKey(reviewedFrom.blockedRunId) },
            ConditionExpression: "#state=:granted AND #version=:version AND runId=:oldRun",
            ExpressionAttributeNames: { "#state": "state", "#version": "version" },
            ExpressionAttributeValues: { ":granted": "granted", ":version": 1,
              ":oldRun": reviewedFrom.blockedRunId } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: officialJobKey(record.job) },
            ConditionExpression: "attribute_not_exists(pk)" } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: "ACTIVE_TASK" },
            ConditionExpression: "attribute_not_exists(pk)" } },
        ] : []),
        ...(crashFrom ? [
          { Update: { TableName: this.table,
            Key: { pk, sk: `DISPATCH#${uuid.parse(crashFrom.crashedRunId)}` },
            UpdateExpression: "SET #state=:blocked, recoveryRunId=:newRun, recoveryReason=:reason REMOVE gsi1pk, gsi1sk",
            ConditionExpression: "(#state=:launched OR #state=:queued OR #state=:reconcile) AND candidateId=:candidate AND runId=:oldRun AND attribute_not_exists(recoveryRunId)",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":blocked": "blocked", ":launched": "launched",
              ":queued": "queued", ":reconcile": "needs_reconciliation",
              ":oldRun": crashFrom.crashedRunId,
              ":candidate": record.candidateId,
              ":newRun": record.runId,
              ":reason": "pre_intent_crash" } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: `RUN#${uuid.parse(crashFrom.crashedRunId)}` },
            ConditionExpression: "candidateId=:candidate AND runId=:oldRun AND subjectId=:subject AND leadId=:lead AND profileArtifactId=:profile AND jobKey=:jobKey AND job=:job AND consentVersion=:version",
            ExpressionAttributeValues: { ":candidate": record.candidateId,
              ":oldRun": crashFrom.crashedRunId, ":subject": record.subjectId,
              ":lead": record.leadId, ":profile": crashFrom.profileArtifactId,
              ":jobKey": record.jobKey, ":job": record.job, ":version": 1 } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: runConsentKey(crashFrom.crashedRunId) },
            ConditionExpression: "#state=:granted AND version=:version AND runId=:oldRun",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":granted": "granted", ":version": 1,
              ":oldRun": crashFrom.crashedRunId } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: `TASK#${uuid.parse(crashFrom.crashedRunId)}` },
            ConditionExpression: "#state=:stopped AND runId=:oldRun AND candidateId=:candidate AND realSubmission=:real",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":stopped": "stopped",
              ":oldRun": crashFrom.crashedRunId, ":candidate": record.candidateId,
              ":real": true } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: `OWNER_TASK#${uuid.parse(crashFrom.crashedRunId)}` },
            ConditionExpression: "attribute_not_exists(pk) OR (#state=:stopped AND purpose=:purpose AND runId=:oldRun AND candidateId=:candidate)",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":stopped": "stopped",
              ":purpose": "provider-material", ":oldRun": crashFrom.crashedRunId,
              ":candidate": record.candidateId } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: "LEASE" },
            ConditionExpression: "attribute_not_exists(pk) OR expiresAt<=:now",
            ExpressionAttributeValues: { ":now": nowEpoch } } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: officialJobKey(record.job) },
            ConditionExpression: "attribute_not_exists(pk)" } },
          { ConditionCheck: { TableName: this.table,
            Key: { pk, sk: "ACTIVE_TASK" },
            ConditionExpression: "attribute_not_exists(pk)" } },
        ] : []),
        { Put: { TableName: this.table, Item: { ...runKey, ...record,
          ...(reviewedFrom ? { reviewedFromRunId: uuid.parse(reviewedFrom.blockedRunId) } : {}),
          ...(crashFrom ? { recoveredFromRunId: uuid.parse(crashFrom.crashedRunId) } : {}) },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: { TableName: this.table,
          Item: { ...consentKey, runId: record.runId, version: 1, state: "granted",
            scope: "apply-one-job", policyVersion: record.policyVersion,
            grantedAt: record.createdAt, subjectId: record.subjectId,
            leadId: record.leadId },
          ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
      return "created";
    } catch (error) {
      if (!conditional(error)) throw error;
      // A concurrent request may have committed. Confirm both immutable rows
      // before treating this as a safe idempotent retry.
      const [run, consent, deleted, priorReview] = await Promise.all([
        this.db.send(new GetCommand({ TableName: this.table, Key: runKey, ConsistentRead: true })),
        this.db.send(new GetCommand({ TableName: this.table, Key: consentKey, ConsistentRead: true })),
        this.db.send(new GetCommand({ TableName: this.table,
          Key: { pk, sk: "DELETED" }, ConsistentRead: true })),
        reviewedFrom || crashFrom ? this.db.send(new GetCommand({ TableName: this.table,
          Key: { pk, sk: `DISPATCH#${uuid.parse(reviewedFrom?.blockedRunId ?? crashFrom!.crashedRunId)}` },
          ConsistentRead: true })) : Promise.resolve(undefined),
      ]);
      if (deleted.Item) throw new RunInputsUnavailableError("Candidate deleted");
      const existing = runSchema.safeParse(run.Item);
      const grant = consentSchema.safeParse(consent.Item);
      const same = existing.success && grant.success
        && (!reviewedFrom || priorReview?.Item?.reviewedRetryRunId === record.runId)
        && (!crashFrom || priorReview?.Item?.recoveryRunId === record.runId)
        && existing.data.reviewedFromRunId === reviewedFrom?.blockedRunId
        && existing.data.recoveredFromRunId === crashFrom?.crashedRunId
        && existing.data.pk === runKey.pk && existing.data.sk === runKey.sk
        && grant.data.pk === consentKey.pk && grant.data.sk === consentKey.sk
        && grant.data.runId === record.runId
        && ["candidateId", "runId", "subjectId", "leadId", "jobKey", "profileArtifactId",
          "consentVersion", "policyVersion"].every(key =>
          (existing.data as Record<string, unknown>)[key] === (record as unknown as Record<string, unknown>)[key])
        && existing.data.job.provider === record.job.provider
        && existing.data.job.employerId === record.job.employerId
        && existing.data.job.requisitionId === record.job.requisitionId
        && grant.data.policyVersion === record.policyVersion;
      if (same) return "existing";
      if (run.Item || consent.Item) throw new RunConflictError("Run ID already used");
      throw new RunInputsUnavailableError("Verified application inputs unavailable");
    }
  }
}

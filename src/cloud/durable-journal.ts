import { createHash, randomUUID } from "node:crypto";
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand,
  TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";

const uuid = z.uuid();
const jobPart = z.string().trim().min(1).max(200);
const officialJobSchema = z.strictObject({
  provider: jobPart,
  employerId: jobPart,
  requisitionId: jobPart,
});

export type OfficialJobIdentity = z.input<typeof officialJobSchema>;
export type SubmissionStatus = "not_started" | "needs_reconciliation" | "confirmed";
export type SubmissionRecord = { status: SubmissionStatus; receiptArtifactId?: string;
  receiptSha256?: string; runId?: string };

/** Metadata returned by a trusted, strongly consistent material-read service.
 * Browser tasks never supply provider tokens, file bytes, or this binding. */
export interface CommittedProviderMaterialBinding {
  attestationId: string; leadId: string; formFingerprint: string;
  materialsSha256: string; postUrl: string; expiresAtEpoch: number;
}

/** Obtained by the trusted broker from strongly read permit and lead rows.
 * Browser-supplied material metadata must never supply this review snapshot. */
export interface TrustedRealSubmissionReview {
  reviewedPostingUrl: string; reviewedLeadFingerprint: string;
  taskDefinitionArn: string; approvedBy: string;
  approvedAtEpoch: number; permitExpiresAtEpoch: number;
  sourceKey: string; provenance: Record<string, unknown>;
  verifiedAtEpoch: number;
}

function consentEpoch(version: number): number {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("Consent version must be a positive integer");
  return version;
}

/** Each application run keeps its own revocable consent. */
export function runConsentKey(runId: string): string {
  return `CONSENT#${uuid.parse(runId).toLowerCase()}`;
}

/** Call only after the posting and requisition have been verified at the employer. */
export function officialJobKey(identity: OfficialJobIdentity): string {
  const value = officialJobSchema.parse(identity);
  return `JOB#${createHash("sha256").update(JSON.stringify([
    value.provider.toLowerCase(), value.employerId.toLowerCase(), value.requisitionId.toLowerCase(),
  ])).digest("hex")}`;
}

function conditionalFailure(error: unknown): boolean {
  const value = error as { name?: string; CancellationReasons?: { Code?: string }[] } | null;
  if (value?.name === "ConditionalCheckFailedException") return true;
  if (value?.name !== "TransactionCanceledException" || !Array.isArray(value.CancellationReasons)) return false;
  const codes = value.CancellationReasons.map((reason) => reason.Code);
  return codes.includes("ConditionalCheckFailed")
    && codes.every((code) => code === "ConditionalCheckFailed" || code === "None");
}

/**
 * DynamoDB's lease TTL is advisory; every mutation checks expiry synchronously.
 * Submission records deliberately have no TTL. A crash after intent is written
 * must go to receipt reconciliation, never to another automatic Submit click.
 */
export class DurableApplicationJournal {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly now: () => number = Date.now,
  ) {
    if (!tableName.trim()) throw new Error("Run ledger table is required");
  }

  private candidateKey(candidateId: string): string {
    return `CANDIDATE#${uuid.parse(candidateId).toLowerCase()}`;
  }

  /** The authenticated consent service alone should call this after recording a user's grant. */
  async grantConsent(candidateId: string, runId: string, version: number): Promise<boolean> {
    const pk = this.candidateKey(candidateId);
    const canonicalRunId = uuid.parse(runId).toLowerCase();
    const epoch = consentEpoch(version);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Update: {
          TableName: this.tableName, Key: { pk, sk: runConsentKey(canonicalRunId) },
          UpdateExpression: "SET runId = :runId, version = :version, #state = :granted, updatedAt = :time",
          ConditionExpression: "attribute_not_exists(version) OR version < :version",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":runId": canonicalRunId, ":version": epoch,
            ":granted": "granted", ":time": new Date(this.now()).toISOString() },
        } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }

  async revokeConsent(candidateId: string, runId: string, version: number): Promise<boolean> {
    const pk = this.candidateKey(candidateId);
    const canonicalRunId = uuid.parse(runId).toLowerCase();
    const epoch = consentEpoch(version);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Update: {
          TableName: this.tableName, Key: { pk, sk: runConsentKey(canonicalRunId) },
          UpdateExpression: "SET #state = :revoked, updatedAt = :time",
          ConditionExpression: "version = :version AND #state = :granted",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":version": epoch, ":granted": "granted",
            ":revoked": "revoked", ":time": new Date(this.now()).toISOString() },
        } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }

  async acquireLease(candidateId: string, runId: string, leaseSeconds = 120): Promise<string | null> {
    const pk = this.candidateKey(candidateId);
    const canonicalRunId = uuid.parse(runId).toLowerCase();
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 900) {
      throw new Error("Lease must last 30 to 900 seconds");
    }
    const now = Math.floor(this.now() / 1000);
    const token = randomUUID();
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: {
          TableName: this.tableName,
          Item: { pk, sk: "LEASE", ownerToken: token, runId: canonicalRunId, expiresAt: now + leaseSeconds },
          ConditionExpression: "attribute_not_exists(pk) OR expiresAt <= :now",
          ExpressionAttributeValues: { ":now": now },
        } },
      ] }));
      return token;
    } catch (error) {
      if (conditionalFailure(error)) return null;
      throw error;
    }
  }

  async renewLease(candidateId: string, token: string, leaseSeconds = 120): Promise<boolean> {
    const pk = this.candidateKey(candidateId);
    uuid.parse(token);
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 900) {
      throw new Error("Lease must last 30 to 900 seconds");
    }
    const now = Math.floor(this.now() / 1000);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Update: {
          TableName: this.tableName, Key: { pk, sk: "LEASE" },
          UpdateExpression: "SET expiresAt = :expiresAt",
          ConditionExpression: "ownerToken = :token AND expiresAt > :now",
          ExpressionAttributeValues: { ":expiresAt": now + leaseSeconds, ":token": token, ":now": now },
        } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }

  async releaseLease(candidateId: string, token: string): Promise<void> {
    const pk = this.candidateKey(candidateId);
    uuid.parse(token);
    try {
      await this.client.send(new DeleteCommand({
        TableName: this.tableName, Key: { pk, sk: "LEASE" },
        ConditionExpression: "ownerToken = :token",
        ExpressionAttributeValues: { ":token": token },
      }));
    } catch (error) {
      if (!conditionalFailure(error)) throw error;
    }
  }

  /** The returned artifact ID reserves exactly one final-click attempt and receipt slot. */
  async beginSubmission(candidateId: string, token: string, runId: string, consentVersion: number,
    job: OfficialJobIdentity): Promise<string | null> {
    return this.reserveSubmitIntent(candidateId, token, runId, consentVersion, job);
  }

  /** The real provider path atomically binds the one-send intent to committed
   * owner materials. A stale/read-only pointer cannot authorize Submit. */
  async beginSubmissionWithMaterials(candidateId: string, token: string, runId: string,
    consentVersion: number, job: OfficialJobIdentity,
    binding: CommittedProviderMaterialBinding,
    review: TrustedRealSubmissionReview): Promise<string | null> {
    if (job.provider.toLowerCase() !== "greenhouse") {
      throw new Error("Provider material intent requires reviewed Greenhouse job");
    }
    return this.reserveSubmitIntent(candidateId, token, runId, consentVersion, job, binding, review);
  }

  private async reserveSubmitIntent(candidateId: string, token: string, runId: string,
    consentVersion: number, job: OfficialJobIdentity,
    binding?: CommittedProviderMaterialBinding,
    review?: TrustedRealSubmissionReview): Promise<string | null> {
    const pk = this.candidateKey(candidateId);
    uuid.parse(token);
    const canonicalRunId = uuid.parse(runId).toLowerCase();
    const epoch = consentEpoch(consentVersion);
    const now = Math.floor(this.now() / 1000);
    if (binding && (!uuid.safeParse(binding.attestationId).success
      || !uuid.safeParse(binding.leadId).success
      || !/^[a-f0-9]{64}$/.test(binding.formFingerprint)
      || !/^[a-f0-9]{64}$/.test(binding.materialsSha256)
      || !binding.postUrl.startsWith("https://")
      || !Number.isSafeInteger(binding.expiresAtEpoch)
      || binding.expiresAtEpoch <= now)) {
      throw new Error("Committed provider materials are unavailable");
    }
    if (binding && (!review || !/^https:\/\//.test(review.reviewedPostingUrl)
      || !/^[a-f0-9]{64}$/.test(review.reviewedLeadFingerprint)
      || !/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\//.test(review.taskDefinitionArn)
      || !/^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:/.test(review.approvedBy)
      || !/^SOURCE#[a-f0-9]{64}$/.test(review.sourceKey)
      || !Number.isSafeInteger(review.approvedAtEpoch)
      || !Number.isSafeInteger(review.permitExpiresAtEpoch)
      || !Number.isSafeInteger(review.verifiedAtEpoch)
      || !review.provenance || typeof review.provenance !== "object"
      || Array.isArray(review.provenance))) {
      throw new Error("Trusted real submission review is unavailable");
    }
    const receiptArtifactId = randomUUID();
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DISPATCH_CONTROL" },
          ConditionExpression: "attribute_not_exists(pk) OR paused = :resumed",
          ExpressionAttributeValues: { ":resumed": false } } },
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: `DISPATCH_CONTROL#${canonicalRunId}` },
          ConditionExpression: "attribute_not_exists(pk) OR paused = :resumed",
          ExpressionAttributeValues: { ":resumed": false } } },
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: {
          TableName: this.tableName, Key: { pk, sk: runConsentKey(canonicalRunId) },
          ConditionExpression: "runId = :runId AND version = :version AND #state = :granted",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":runId": canonicalRunId, ":version": epoch, ":granted": "granted" },
        } },
        { ConditionCheck: {
          TableName: this.tableName, Key: { pk, sk: "LEASE" },
          ConditionExpression: "ownerToken = :token AND runId = :runId AND expiresAt > :now",
          ExpressionAttributeValues: { ":token": token, ":runId": canonicalRunId, ":now": now },
        } },
        ...(binding ? [
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk, sk: `TASK#${canonicalRunId}` },
            ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:started AND realSubmission=:real AND taskDefinitionArn=:task",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":candidate": uuid.parse(candidateId).toLowerCase(),
              ":run": canonicalRunId, ":started": "started", ":real": true,
              ":task": review!.taskDefinitionArn } } },
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk, sk: `DISPATCH#${canonicalRunId}` },
            ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:launched",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":candidate": uuid.parse(candidateId).toLowerCase(),
              ":run": canonicalRunId, ":launched": "launched" } } },
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk, sk: `RUN#${canonicalRunId}` },
            ConditionExpression: "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND consentVersion=:version",
            ExpressionAttributeValues: { ":candidate": uuid.parse(candidateId).toLowerCase(),
              ":run": canonicalRunId, ":job": officialJobKey(job),
              ":lead": binding.leadId, ":version": epoch } } },
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk, sk: `REAL_SUBMISSION_PERMIT#${canonicalRunId}` },
            ConditionExpression: "#state=:approved AND candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND consentVersion=:version AND reviewedPostingUrl=:url AND reviewedLeadFingerprint=:fingerprint AND taskDefinitionArn=:task AND approvedBy=:reviewer AND approvedAtEpoch=:approvedAt AND expiresAtEpoch=:permitExpiry AND approvedAtEpoch<=:now AND expiresAtEpoch>:now",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":approved": "approved",
              ":candidate": uuid.parse(candidateId).toLowerCase(), ":run": canonicalRunId,
              ":job": officialJobKey(job), ":lead": binding.leadId,
              ":version": epoch, ":url": review!.reviewedPostingUrl,
              ":fingerprint": review!.reviewedLeadFingerprint,
              ":task": review!.taskDefinitionArn, ":reviewer": review!.approvedBy,
              ":approvedAt": review!.approvedAtEpoch,
              ":permitExpiry": review!.permitExpiresAtEpoch, ":now": now } } },
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk, sk: `REVIEWED_FORM_ACTION#${canonicalRunId}` },
            ConditionExpression: "#state=:reviewed AND candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND ownerToken=:token AND consentVersion=:version AND postUrl=:post AND reviewedLeadFingerprint=:fingerprint AND taskDefinitionArn=:task AND reviewedAtEpoch<=:now AND expiresAtEpoch>:now",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":reviewed": "reviewed",
              ":candidate": uuid.parse(candidateId).toLowerCase(), ":run": canonicalRunId,
              ":job": officialJobKey(job), ":lead": binding.leadId, ":token": token,
              ":version": epoch, ":post": binding.postUrl,
              ":fingerprint": review!.reviewedLeadFingerprint,
              ":task": review!.taskDefinitionArn, ":now": now } } },
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk: `LEAD#${binding.leadId}`, sk: "VERIFIED" },
            ConditionExpression: "#status=:open AND leadId=:lead AND jobKey=:job AND canonicalUrl=:url AND sourceKey=:source AND provenance=:provenance AND verifiedAtEpoch=:verified AND expiresAt>:now AND attribute_not_exists(embeddedApplicationUrl)",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: { ":open": "open", ":lead": binding.leadId,
              ":job": officialJobKey(job), ":url": review!.reviewedPostingUrl,
              ":source": review!.sourceKey, ":provenance": review!.provenance,
              ":verified": review!.verifiedAtEpoch, ":now": now } } },
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk, sk: `PROVIDER_INPUTS_CURRENT#${canonicalRunId}` },
            ConditionExpression: "attestationId=:attestation AND formFingerprint=:form",
            ExpressionAttributeValues: { ":attestation": binding.attestationId,
              ":form": binding.formFingerprint } } },
          { ConditionCheck: { TableName: this.tableName,
            Key: { pk, sk: `PROVIDER_INPUTS#${canonicalRunId}#${binding.attestationId}` },
            ConditionExpression: "#state=:attested AND candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND leaseToken=:token AND consentVersion=:version AND formFingerprint=:form AND materialsSha256=:digest AND postUrl=:post AND expiresAtEpoch=:expiry AND expiresAtEpoch>:now",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":attested": "attested",
              ":candidate": uuid.parse(candidateId).toLowerCase(), ":run": canonicalRunId,
              ":job": officialJobKey(job), ":lead": binding.leadId, ":token": token,
              ":version": epoch,
              ":form": binding.formFingerprint, ":digest": binding.materialsSha256,
              ":post": binding.postUrl, ":expiry": binding.expiresAtEpoch,
              ":now": now } } },
        ] : []),
        { Put: {
          TableName: this.tableName,
          Item: { pk, sk: officialJobKey(job), state: "submit_intent", ownerToken: token,
            runId: canonicalRunId, consentVersion: epoch, receiptArtifactId,
            ...(binding ? { providerAttestationId: binding.attestationId,
              providerMaterialsSha256: binding.materialsSha256,
              providerFormFingerprint: binding.formFingerprint } : {}),
            createdAt: new Date(this.now()).toISOString() },
          ConditionExpression: "attribute_not_exists(pk)",
        } },
      ] }));
      return receiptArtifactId;
    } catch (error) {
      if (conditionalFailure(error)) return null;
      throw error;
    }
  }

  /** Durable upper bound on synthetic final clicks. The browser must receive this
   * one-time grant before calling click(); a crash after this write can leave the
   * count at one without a click, but no second grant can be issued. */
  async recordSyntheticFinalClick(candidateId: string, token: string, runId: string,
    consentVersion: number, job: OfficialJobIdentity): Promise<boolean> {
    if (job.provider !== "synthetic" || job.employerId !== "fixture"
      || !/^[a-zA-Z0-9-]{1,80}$/.test(job.requisitionId)) {
      throw new Error("Synthetic click audit requires a fixture job");
    }
    const pk = this.candidateKey(candidateId);
    uuid.parse(token);
    const canonicalRunId = uuid.parse(runId).toLowerCase();
    const epoch = consentEpoch(consentVersion);
    const now = Math.floor(this.now() / 1000);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: this.tableName,
          Key: { pk, sk: runConsentKey(canonicalRunId) },
          ConditionExpression: "runId = :runId AND version = :version AND #state = :granted",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":runId": canonicalRunId, ":version": epoch,
            ":granted": "granted" } } },
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "LEASE" },
          ConditionExpression: "ownerToken = :token AND runId = :runId AND expiresAt > :now",
          ExpressionAttributeValues: { ":token": token, ":runId": canonicalRunId,
            ":now": now } } },
        { Update: { TableName: this.tableName, Key: { pk, sk: officialJobKey(job) },
          UpdateExpression: "SET syntheticClickAttempts = :one",
          ConditionExpression: "#state = :intent AND ownerToken = :token AND runId = :runId AND attribute_not_exists(syntheticClickAttempts)",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":one": 1, ":intent": "submit_intent",
            ":token": token, ":runId": canonicalRunId } } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }

  async readSyntheticClickAttempts(candidateId: string, job: OfficialJobIdentity): Promise<number> {
    if (job.provider !== "synthetic" || job.employerId !== "fixture"
      || !/^[a-zA-Z0-9-]{1,80}$/.test(job.requisitionId)) {
      throw new Error("Synthetic click audit requires a fixture job");
    }
    const result = await this.client.send(new GetCommand({ TableName: this.tableName,
      Key: { pk: this.candidateKey(candidateId), sk: officialJobKey(job) }, ConsistentRead: true }));
    const value: unknown = result.Item?.syntheticClickAttempts ?? 0;
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      throw new Error("Synthetic click audit is malformed");
    }
    return value as number;
  }

  /** Use after a click failed ambiguously; no future worker may retry the click. */
  async markUncertain(candidateId: string, token: string, job: OfficialJobIdentity): Promise<void> {
    const pk = this.candidateKey(candidateId);
    uuid.parse(token);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Update: {
          TableName: this.tableName, Key: { pk, sk: officialJobKey(job) },
          UpdateExpression: "SET #state = :uncertain",
          ConditionExpression: "#state = :intent AND ownerToken = :token",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":uncertain": "uncertain", ":intent": "submit_intent", ":token": token },
        } },
      ] }));
    } catch (error) {
      if (!conditionalFailure(error)) throw error;
    }
  }

  /** Requires a fresh lease and an independently verified exact-job receipt. */
  async confirmAfterVerification(candidateId: string, token: string, job: OfficialJobIdentity,
    receipt: { artifactId: string; sha256: string }): Promise<boolean> {
    const pk = this.candidateKey(candidateId);
    uuid.parse(token);
    uuid.parse(receipt.artifactId);
    if (!/^[a-f0-9]{64}$/i.test(receipt.sha256)) throw new Error("Receipt digest must be SHA-256");
    const now = Math.floor(this.now() / 1000);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: {
          TableName: this.tableName, Key: { pk, sk: "LEASE" },
          ConditionExpression: "ownerToken = :token AND expiresAt > :now",
          ExpressionAttributeValues: { ":token": token, ":now": now },
        } },
        { Update: {
          TableName: this.tableName, Key: { pk, sk: officialJobKey(job) },
          UpdateExpression: "SET #state = :confirmed, receiptArtifactId = :artifact, receiptSha256 = :digest, confirmedAt = :time",
          ConditionExpression: "(#state = :intent OR #state = :uncertain) AND receiptArtifactId = :artifact AND attribute_not_exists(receiptSha256)",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":confirmed": "confirmed", ":intent": "submit_intent",
            ":uncertain": "uncertain", ":artifact": receipt.artifactId, ":digest": receipt.sha256.toLowerCase(),
            ":time": new Date(this.now()).toISOString() },
        } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }

  /** Only a separate trusted verifier may call this after checking the stored
   * receipt and independent employer evidence. The transaction rechecks consent,
   * deletion, exact run, lease, and the one reserved receipt slot. */
  async confirmTrustedReceipt(candidateId: string, token: string, runId: string,
    consentVersion: number, job: OfficialJobIdentity,
    receipt: { artifactId: string; sha256: string }): Promise<boolean> {
    const pk = this.candidateKey(candidateId);
    const canonicalRunId = uuid.parse(runId).toLowerCase();
    const epoch = consentEpoch(consentVersion);
    uuid.parse(token);
    uuid.parse(receipt.artifactId);
    if (!/^[a-f0-9]{64}$/.test(receipt.sha256)) throw new Error("Receipt digest must be SHA-256");
    const now = Math.floor(this.now() / 1000);
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: `RUN#${canonicalRunId}` },
          ConditionExpression: "candidateId = :candidate AND runId = :runId AND consentVersion = :version AND jobKey = :job",
          ExpressionAttributeValues: { ":candidate": uuid.parse(candidateId).toLowerCase(),
            ":runId": canonicalRunId, ":version": epoch, ":job": officialJobKey(job) } } },
        { ConditionCheck: { TableName: this.tableName,
          Key: { pk, sk: `REAL_SUBMISSION_PERMIT#${canonicalRunId}` },
          ConditionExpression: "candidateId = :candidate AND runId = :runId AND consentVersion = :version AND jobKey = :job AND #state = :approved",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":candidate": uuid.parse(candidateId).toLowerCase(),
            ":runId": canonicalRunId, ":version": epoch, ":job": officialJobKey(job),
            ":approved": "approved" } } },
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: runConsentKey(canonicalRunId) },
          ConditionExpression: "runId = :runId AND version = :version AND #state = :granted",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":runId": canonicalRunId, ":version": epoch,
            ":granted": "granted" } } },
        { ConditionCheck: { TableName: this.tableName, Key: { pk, sk: "LEASE" },
          ConditionExpression: "ownerToken = :token AND runId = :runId AND expiresAt > :now",
          ExpressionAttributeValues: { ":token": token, ":runId": canonicalRunId,
            ":now": now } } },
        { Update: { TableName: this.tableName, Key: { pk, sk: officialJobKey(job) },
          UpdateExpression: "SET #state = :confirmed, receiptArtifactId = :artifact, receiptSha256 = :digest, confirmedAt = :time",
          ConditionExpression: "(#state = :intent OR #state = :uncertain) AND runId = :runId AND consentVersion = :version AND receiptArtifactId = :artifact AND attribute_not_exists(receiptSha256)",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":confirmed": "confirmed", ":intent": "submit_intent",
            ":uncertain": "uncertain", ":runId": canonicalRunId, ":version": epoch,
            ":artifact": receipt.artifactId, ":digest": receipt.sha256,
            ":time": new Date(this.now()).toISOString() } } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }

  async readSubmission(candidateId: string, job: OfficialJobIdentity): Promise<SubmissionRecord> {
    const result = await this.client.send(new GetCommand({
      TableName: this.tableName, Key: { pk: this.candidateKey(candidateId), sk: officialJobKey(job) },
      ConsistentRead: true,
    }));
    if (!result.Item) return { status: "not_started" };
    const artifactId = uuid.parse(result.Item.receiptArtifactId);
    if (result.Item.state === "confirmed") {
      const digest = result.Item.receiptSha256;
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new Error("Confirmed receipt digest unavailable");
      }
      return { status: "confirmed", receiptArtifactId: artifactId,
        receiptSha256: digest, runId: uuid.parse(result.Item.runId) };
    }
    return { status: "needs_reconciliation", receiptArtifactId: artifactId,
      runId: uuid.parse(result.Item.runId) };
  }

  async submissionStatus(candidateId: string, job: OfficialJobIdentity): Promise<SubmissionStatus> {
    return (await this.readSubmission(candidateId, job)).status;
  }

  /** Write before deleting candidate records; old SQS messages can no longer obtain a lease. */
  async tombstoneCandidate(candidateId: string): Promise<void> {
    const pk = this.candidateKey(candidateId);
    await this.client.send(new PutCommand({
      TableName: this.tableName, Item: { pk, sk: "DELETED", deletedAt: new Date(this.now()).toISOString() },
      ConditionExpression: "attribute_not_exists(pk)",
    })).catch((error: unknown) => {
      if (!conditionalFailure(error)) throw error;
    });
  }
}

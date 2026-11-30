import { createHash, createPublicKey, verify } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { CandidateVault } from "./candidate-vault.js";
import { officialJobKey } from "./durable-journal.js";
import { exactClassicGreenhousePost } from "./reviewed-form-action.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";
import { DynamoCandidatePlanStatus } from "../hosted/aws-plan-status.js";
import { requireHostedAccess, hostedEntitlementStorageKey } from "../hosted/entitlement.js";
import { entitlementStateKey } from "../hosted/entitlement-state.js";
import { canonicalQuestionPromptPayload, questionSnapshotDigest } from "../hosted/aws-question-prompt-store.js";
import { ManifestVersionRejectedError, type ExactQuestionAnswer,
  type FactBackedManifestPorts, type FactBackedRun,
  type ManifestVersionRecord, type ReviewedApprovalSource,
  type VerifiedProviderMaterials, type PreIntentMaterialRun } from "./fact-backed-form-manifest.js";
import { assertProviderCaptureBinding,
  verifySignedProviderCapture } from "./provider-material-attestation.js";
import { providerAttemptKey, PROVIDER_ATTEMPT_HOLD_SECONDS,
  PROVIDER_RECOVERY_PARTITION } from "./provider-material-attempt.js";
import { providerMaterialRecordSha256 } from "./provider-material-operation-id.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const fieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_\[\].-]{0,127}$/);
const safeFilename = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/);
const jobKeySchema = z.string().regex(/^JOB#[a-f0-9]{64}$/);
const jobSchema = z.object({ provider: z.literal("greenhouse"),
  employerId: z.string().min(1), requisitionId: z.string().regex(/^\d{1,20}$/) });
const runSchema = z.object({ candidateId: uuid, runId: uuid,
  subjectId: z.string().min(1), leadId: uuid, profileArtifactId: uuid,
  consentVersion: z.number().int().positive(), jobKey: jobKeySchema,
  job: jobSchema, reviewedFromRunId: uuid.optional() });
const promptSchema = z.object({ candidateId: uuid, runId: uuid,
  promptId: uuid, jobKey: jobKeySchema, formFingerprint: hex,
  leadId: uuid, reviewedLeadFingerprint: hex,
  questionFingerprint: hex, snapshotSha256: hex,
  leaseToken: uuid, consentVersion: z.number().int().positive(),
  state: z.literal("needs_human"), attestedBy: z.string().min(1),
  capturedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(), signedPayload: z.unknown(),
  signatureBase64: z.base64() });
const signedPromptIdentity = z.object({ candidateId: uuid, runId: uuid,
  promptId: uuid, jobKey: jobKeySchema, formFingerprint: hex,
  leadId: uuid, reviewedLeadFingerprint: hex,
  questionFingerprint: hex, snapshotSha256: hex, leaseToken: uuid,
  consentVersion: z.number().int().positive(), attestedBy: z.string().min(1),
  capturedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(), snapshot: z.unknown() });
const approvalSchema = z.object({ candidateId: uuid, runId: uuid,
  promptId: uuid, jobKey: jobKeySchema, formFingerprint: hex,
  questionFingerprint: hex, answerSha256: hex, answerArtifactId: uuid,
  leaseToken: uuid, consentVersion: z.number().int().positive(),
  useScope: z.literal("this-run-only"), state: z.literal("active"),
  version: z.literal(1), createdAtEpoch: z.number().int().positive() });
const providerMaterialsSchema = z.strictObject({ attestationId: uuid,
  candidateId: uuid, runId: uuid, jobKey: jobKeySchema, leadId: uuid,
  leaseToken: uuid, consentVersion: z.number().int().positive(),
  postUrl: z.url(), formFingerprint: hex,
  capturedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(),
  hiddenValues: z.array(z.strictObject({ name: fieldName,
    value: z.string().min(1).max(4096).refine(value =>
      !/[\u0000-\u001f\u007f]/.test(value)) })).max(20),
  files: z.array(z.strictObject({ name: fieldName, artifactId: uuid,
    filename: safeFilename, contentType: z.literal("application/pdf"),
    sha256: hex, sizeBytes: z.number().int().min(100).max(2 * 1024 * 1024) })).max(1),
});
const providerRowSchema = z.object({ candidateId: uuid, runId: uuid,
  jobKey: jobKeySchema, leadId: uuid, leaseToken: uuid,
  consentVersion: z.number().int().positive(), postUrl: z.url(),
  formFingerprint: hex, capturedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(), materialsSha256: hex,
  captureArtifactId: uuid, fileArtifactId: uuid.optional(),
  state: z.literal("attested") });
const recordSchema = z.object({ version: z.literal(1), artifactId: uuid,
  sha256: hex, candidateId: uuid, runId: uuid, subjectId: z.string().min(1),
  jobKey: jobKeySchema, leadId: uuid, receiptArtifactId: uuid, profileArtifactId: uuid,
  profileSha256: hex, formFingerprint: hex, postUrl: z.url(),
  leaseToken: uuid, consentVersion: z.number().int().positive(),
  approvedQuestions: z.array(z.object({ promptId: uuid, sourceRunId: uuid,
    sourceLeaseToken: uuid, sourceConsentVersion: z.number().int().positive(),
    questionFingerprint: hex, answerSha256: hex,
    reviewedLeadFingerprint: hex })).max(35),
  providerMaterials: z.object({ attestationId: uuid, sha256: hex,
    fileArtifactId: uuid.optional(), capturedAtEpoch: z.number().int().nonnegative(),
    expiresAtEpoch: z.number().int().positive() }).optional() });
const conditional = (error: unknown) => {
  const value = error as { name?: string; CancellationReasons?: { Code?: string }[] } | null;
  if (value?.name === "ConditionalCheckFailedException") return true;
  return value?.name === "TransactionCanceledException"
    && value.CancellationReasons?.some(reason => reason.Code === "ConditionalCheckFailed") === true
    && value.CancellationReasons.every(reason => reason.Code === "ConditionalCheckFailed"
      || reason.Code === "None");
};

/** Trusted reviewer identity only; IAM must exclude the browser task from
 * QUESTION_APPROVAL, QUESTION_PROMPT, and APPROVED_FORM_MANIFEST writes. */
export class DynamoFactBackedManifestLedger implements Pick<FactBackedManifestPorts,
  "loadCurrentRun" | "loadReviewedApprovalSource" | "loadExactAnswer"
  | "loadVerifiedProviderMaterials"
  | "putEncryptedManifest" | "readEncryptedManifestVerified"
  | "reserveManifestAttempt" | "commitManifestVersion"> {
  private readonly plans: DynamoCandidatePlanStatus;
  private readonly attesterKeys = new Map<string, ReturnType<typeof createPublicKey>>();
  private readonly providerAttesterPems = new Map<string, string>();
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly ledgerTable: string, private readonly entitlementTable: string,
    private readonly vault: Pick<CandidateVault,
      "read" | "readQuestionApproval" | "putApprovedForm"
      | "readApprovedFormVerified" | "deleteApprovedForm"
      | "readProviderInputs" | "readVerifiedJobPdf">,
    trustedAttesters: ReadonlyMap<string, string>,
    private readonly nowEpoch: () => number = () => Math.floor(Date.now() / 1000),
    trustedProviderAttesters: ReadonlyMap<string, string> = new Map()) {
    if (ledgerTable !== "openapply-staging-run-ledger" || !entitlementTable
      || ledgerTable === entitlementTable || trustedAttesters.size < 1) {
      throw new Error("Trusted manifest ledger unavailable");
    }
    for (const [id, pem] of trustedAttesters) {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== "ed25519") throw new Error("Ed25519 attester key required");
      this.attesterKeys.set(id, key);
    }
    for (const [id, pem] of trustedProviderAttesters) {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== "ed25519") throw new Error("Ed25519 provider owner key required");
      this.providerAttesterPems.set(id, pem);
    }
    this.plans = new DynamoCandidatePlanStatus(db, entitlementTable);
  }

  private async read(pk: string, sk: string) {
    return (await this.db.send(new GetCommand({ TableName: this.ledgerTable,
      Key: { pk, sk }, ConsistentRead: true }))).Item;
  }

  async loadVerifiedProviderMaterials(candidateIdInput: string, runIdInput: string,
    formFingerprintInput: string): Promise<VerifiedProviderMaterials | null> {
    const candidateId = uuid.parse(candidateIdInput);
    const runId = uuid.parse(runIdInput);
    const formFingerprint = hex.parse(formFingerprintInput);
    const current = await this.loadCurrentRun(candidateId, runId);
    if (!current) return null;
    const pk = `CANDIDATE#${candidateId}`;
    const pointer = await this.read(pk, `PROVIDER_INPUTS_CURRENT#${runId}`);
    const attestationId = uuid.safeParse(pointer?.attestationId);
    if (!attestationId.success) return null;
    const parsed = providerRowSchema.safeParse(await this.read(pk,
      `PROVIDER_INPUTS#${runId}#${attestationId.data}`));
    if (!parsed.success) return null;
    const row = parsed.data;
    const now = this.nowEpoch();
    if (pointer?.formFingerprint !== formFingerprint
      || pointer?.attestationId !== attestationId.data
      || row.candidateId !== candidateId || row.runId !== runId
      || row.jobKey !== officialJobKey(current.job)
      || row.leadId !== current.leadId || row.leaseToken !== current.leaseToken
      || row.consentVersion !== current.consentVersion
      || row.postUrl !== current.postUrl || row.formFingerprint !== formFingerprint
      || row.capturedAtEpoch > now || row.expiresAtEpoch <= now
      || row.expiresAtEpoch - row.capturedAtEpoch > 600) return null;
    const bytes = await this.vault.readProviderInputs(candidateId, runId,
      row.captureArtifactId);
    try {
      const stored = z.strictObject({ record: providerMaterialsSchema,
        signed: z.unknown() }).parse(JSON.parse(bytes.toString("utf8")));
      const signed = verifySignedProviderCapture(stored.signed, this.providerAttesterPems);
      assertProviderCaptureBinding(signed.payload, current, now);
      const record = stored.record;
      if (record.attestationId !== attestationId.data
        || record.candidateId !== candidateId || record.runId !== runId
        || record.jobKey !== row.jobKey || record.leadId !== row.leadId
        || record.leaseToken !== row.leaseToken
        || record.consentVersion !== row.consentVersion
        || record.postUrl !== row.postUrl
        || record.formFingerprint !== row.formFingerprint
        || record.capturedAtEpoch !== row.capturedAtEpoch
        || record.expiresAtEpoch !== row.expiresAtEpoch
        || signed.payload.candidateId !== candidateId
        || signed.payload.runId !== runId
        || signed.payload.jobKey !== row.jobKey
        || signed.payload.leadId !== row.leadId
        || signed.payload.leaseToken !== row.leaseToken
        || signed.payload.consentVersion !== row.consentVersion
        || signed.payload.postUrl !== row.postUrl
        || signed.payload.formFingerprint !== row.formFingerprint
        || JSON.stringify(signed.payload.hiddenValues) !== JSON.stringify(record.hiddenValues)
        || signed.payload.files.length !== record.files.length
        || Boolean(record.files[0]) !== Boolean(row.fileArtifactId)
        || record.files.some((item, index) => item.artifactId !== row.fileArtifactId
          || item.name !== signed.payload.files[index]?.name
          || item.filename !== signed.payload.files[index]?.filename
          || item.contentType !== signed.payload.files[index]?.contentType)) return null;
      const materialsSha256 = createHash("sha256").update(JSON.stringify({
        providerTokens: record.hiddenValues,
        files: record.files.map(({ name, filename, contentType, sha256 }) =>
          ({ name, filename, contentType, sha256 })) })).digest("hex");
      if (materialsSha256 !== row.materialsSha256) return null;
      if (record.files[0]) {
        const pdf = await this.vault.readVerifiedJobPdf(candidateId, runId,
          record.files[0].artifactId, record.files[0].sha256);
        try { if (pdf.byteLength !== record.files[0].sizeBytes) return null; }
        finally { pdf.fill(0); }
      }
      return record;
    } finally { bytes.fill(0); }
  }

  async reserveProviderAttempt(value: VerifiedProviderMaterials,
    captureArtifactIdInput: string): Promise<void> {
    const record = providerMaterialsSchema.parse(value);
    const captureArtifactId = uuid.parse(captureArtifactIdInput);
    const now = this.nowEpoch();
    if (!Number.isSafeInteger(now) || now <= 0
      || now > Number.MAX_SAFE_INTEGER - PROVIDER_ATTEMPT_HOLD_SECONDS
      || record.expiresAtEpoch <= now) throw new Error("Provider attempt clock unavailable");
    const key = providerAttemptKey(record.candidateId, record.runId,
      record.attestationId);
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: key.pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: key.pk, sk: `RUN#${record.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND consentVersion=:version",
        ExpressionAttributeValues: { ":candidate": record.candidateId,
          ":run": record.runId, ":job": record.jobKey,
          ":lead": record.leadId, ":version": record.consentVersion } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: key.pk, sk: `CONSENT#${record.runId}` },
        ConditionExpression: "#state=:granted AND version=:version AND #scope=:scope",
        ExpressionAttributeNames: { "#state": "state", "#scope": "scope" },
        ExpressionAttributeValues: { ":granted": "granted",
          ":version": record.consentVersion, ":scope": "apply-one-job" } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: key.pk, sk: "LEASE" },
        ConditionExpression: "runId=:run AND ownerToken=:owner AND expiresAt>:now",
        ExpressionAttributeValues: { ":run": record.runId,
          ":owner": record.leaseToken, ":now": now } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: key.pk, sk: `REVIEWED_FORM_ACTION#${record.runId}` },
        ConditionExpression: "#state=:reviewed AND candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND ownerToken=:owner AND consentVersion=:version AND postUrl=:url AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":reviewed": "reviewed",
          ":candidate": record.candidateId, ":run": record.runId,
          ":job": record.jobKey, ":lead": record.leadId,
          ":owner": record.leaseToken, ":version": record.consentVersion,
          ":url": record.postUrl, ":now": now } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: key.pk, sk: `REAL_SUBMISSION_PERMIT#${record.runId}` },
        ConditionExpression: "#state=:approved AND candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND consentVersion=:version AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":approved": "approved",
          ":candidate": record.candidateId, ":run": record.runId,
          ":job": record.jobKey, ":lead": record.leadId,
          ":version": record.consentVersion, ":now": now } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: key.pk, sk: record.jobKey },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName: this.ledgerTable,
        Item: { ...key, candidateId: record.candidateId, runId: record.runId,
          leaseToken: record.leaseToken,
          attestationId: record.attestationId, captureArtifactId,
          recordSha256: providerMaterialRecordSha256(record),
          ...(record.files[0] ? { fileArtifactId: record.files[0].artifactId } : {}),
          state: "pending", expiresAtEpoch: now + PROVIDER_ATTEMPT_HOLD_SECONDS,
          approvalRecoveryPk: PROVIDER_RECOVERY_PARTITION,
          approvalRecoveryDue: now + PROVIDER_ATTEMPT_HOLD_SECONDS,
          recoveryPass: 0 },
        ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
  }

  async commitProviderMaterials(value: VerifiedProviderMaterials,
    captureArtifactIdInput: string, materialsSha256Input: string): Promise<void> {
    const record = providerMaterialsSchema.parse(value);
    const captureArtifactId = uuid.parse(captureArtifactIdInput);
    const materialsSha256 = hex.parse(materialsSha256Input);
    const current = await this.loadPreIntentMaterialRun(record.candidateId, record.runId);
    const now = this.nowEpoch();
    if (!current || record.jobKey !== officialJobKey(current.job)
      || record.leadId !== current.leadId || record.leaseToken !== current.leaseToken
      || record.consentVersion !== current.consentVersion
      || record.postUrl !== current.postUrl || record.capturedAtEpoch > now
      || record.expiresAtEpoch <= now
      || record.expiresAtEpoch - record.capturedAtEpoch > 600) {
      throw new Error("Current provider material run unavailable");
    }
    const pk = `CANDIDATE#${record.candidateId}`;
    const [action, permit, lead] = await Promise.all([
      this.read(pk, `REVIEWED_FORM_ACTION#${record.runId}`),
      this.read(pk, `REAL_SUBMISSION_PERMIT#${record.runId}`),
      this.read(`LEAD#${record.leadId}`, "VERIFIED"),
    ]);
    let leadFingerprint;
    try { leadFingerprint = officialLeadReviewFingerprint(lead); }
    catch { throw new Error("Exact reviewed lead unavailable"); }
    if (!permit || !action?.taskDefinitionArn || action.taskDefinitionArn !== permit.taskDefinitionArn
      || !Number.isSafeInteger(permit.approvedAtEpoch)
      || permit.approvedAtEpoch > now || permit.expiresAtEpoch <= now
      || permit.expiresAtEpoch - permit.approvedAtEpoch > 900
      || lead?.status !== "open" || lead.expiresAt <= now
      || lead.jobKey !== record.jobKey || lead.leadId !== record.leadId
      || leadFingerprint !== action.reviewedLeadFingerprint
      || leadFingerprint !== permit.reviewedLeadFingerprint
      || lead.canonicalUrl !== permit.reviewedPostingUrl) {
      throw new Error("Reviewed action or permit changed");
    }
    const manifestDigest = createHash("sha256").update(JSON.stringify({
      providerTokens: record.hiddenValues,
      files: record.files.map(({ name, filename, contentType, sha256 }) =>
        ({ name, filename, contentType, sha256 })) })).digest("hex");
    if (manifestDigest !== materialsSha256) throw new Error("Provider material digest changed");
    const capture = await this.vault.readProviderInputs(record.candidateId,
      record.runId, captureArtifactId);
    try {
      const stored = z.strictObject({ record: providerMaterialsSchema,
        signed: z.unknown() }).parse(JSON.parse(capture.toString("utf8")));
      const signed = verifySignedProviderCapture(stored.signed, this.providerAttesterPems);
      assertProviderCaptureBinding(signed.payload, current, now);
      if (JSON.stringify(stored.record) !== JSON.stringify(record)
        || signed.payload.candidateId !== record.candidateId
        || signed.payload.runId !== record.runId
        || signed.payload.jobKey !== record.jobKey
        || signed.payload.leadId !== record.leadId
        || signed.payload.leaseToken !== record.leaseToken
        || signed.payload.consentVersion !== record.consentVersion
        || signed.payload.postUrl !== record.postUrl
        || signed.payload.formFingerprint !== record.formFingerprint
        || signed.payload.capturedAtEpoch !== record.capturedAtEpoch
        || signed.payload.expiresAtEpoch !== record.expiresAtEpoch
        || JSON.stringify(signed.payload.hiddenValues) !== JSON.stringify(record.hiddenValues)
        || signed.payload.files.length !== record.files.length
        || record.files.some((item, index) =>
          item.name !== signed.payload.files[index]?.name
          || item.filename !== signed.payload.files[index]?.filename
          || item.contentType !== signed.payload.files[index]?.contentType)) {
        throw new Error("Provider capture artifact changed");
      }
    } finally { capture.fill(0); }
    if (record.files[0]) {
      const pdf = await this.vault.readVerifiedJobPdf(record.candidateId,
        record.runId, record.files[0].artifactId, record.files[0].sha256);
      try { if (pdf.byteLength !== record.files[0].sizeBytes) {
        throw new Error("Verified job PDF size changed");
      } } finally { pdf.fill(0); }
    }
    const stable = await this.plans.loadStablePaidRows(current.subjectId);
    if (!stable) throw new Error("Paid access changed");
    let access;
    try { access = requireHostedAccess(current.subjectId,
      stable.rows.map(row => row.record), new Date(now * 1000)); }
    catch { throw new Error("Paid access unavailable"); }
    const entitlement = stable.rows.find(row => row.sk ===
      `ENTITLEMENT#${access.kind}#${access.sourceId}`);
    if (!entitlement || access.kind === "free-grant"
      || entitlement.sk !== hostedEntitlementStorageKey(entitlement.record)) {
      throw new Error("Paid access unavailable");
    }
    const checks: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]>["TransactItems"] = [
      { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: `RUN#${record.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND subjectId=:subject AND jobKey=:job AND leadId=:lead AND profileArtifactId=:profile AND consentVersion=:version",
        ExpressionAttributeValues: { ":candidate": record.candidateId,
          ":run": record.runId, ":job": record.jobKey, ":lead": record.leadId,
          ":subject": current.subjectId, ":profile": current.profileArtifactId,
          ":version": record.consentVersion } } },
      { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: `CONSENT#${record.runId}` },
        ConditionExpression: "runId=:run AND version=:version AND #state=:granted AND #scope=:scope",
        ExpressionAttributeNames: { "#state": "state", "#scope": "scope" },
        ExpressionAttributeValues: { ":run": record.runId,
          ":version": record.consentVersion, ":granted": "granted",
          ":scope": "apply-one-job" } } },
      { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: "LEASE" },
        ConditionExpression: "runId=:run AND ownerToken=:owner AND expiresAt>:now",
        ExpressionAttributeValues: { ":run": record.runId,
          ":owner": record.leaseToken, ":now": now } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk, sk: `REVIEWED_FORM_ACTION#${record.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND ownerToken=:owner AND consentVersion=:version AND postUrl=:url AND taskDefinitionArn=:task AND reviewedLeadFingerprint=:fingerprint AND #state=:reviewed AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": record.candidateId,
          ":run": record.runId, ":job": record.jobKey, ":lead": record.leadId,
          ":owner": record.leaseToken, ":version": record.consentVersion,
          ":url": record.postUrl, ":task": action.taskDefinitionArn,
          ":fingerprint": leadFingerprint, ":reviewed": "reviewed", ":now": now } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk, sk: `REAL_SUBMISSION_PERMIT#${record.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND consentVersion=:version AND taskDefinitionArn=:task AND reviewedLeadFingerprint=:fingerprint AND reviewedPostingUrl=:posting AND #state=:approved AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": record.candidateId,
          ":run": record.runId, ":job": record.jobKey, ":lead": record.leadId,
          ":version": record.consentVersion, ":task": permit.taskDefinitionArn,
          ":fingerprint": leadFingerprint, ":posting": lead.canonicalUrl,
          ":approved": "approved", ":now": now } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: `LEAD#${record.leadId}`, sk: "VERIFIED" },
        ConditionExpression: "#status=:open AND leadId=:lead AND jobKey=:job AND canonicalUrl=:posting AND expiresAt>:now AND attribute_not_exists(embeddedApplicationUrl)",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":open": "open", ":lead": record.leadId,
          ":job": record.jobKey, ":posting": lead.canonicalUrl, ":now": now } } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk, sk: record.jobKey },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.entitlementTable,
        Key: { pk: entitlement.pk, sk: entitlement.sk },
        ConditionExpression: "#record=:record",
        ExpressionAttributeNames: { "#record": "record" },
        ExpressionAttributeValues: { ":record": entitlement.record } } },
      { ConditionCheck: { TableName: this.entitlementTable,
        Key: { pk: entitlement.pk, sk: entitlementStateKey },
        ConditionExpression: "revision=:revision",
        ExpressionAttributeValues: { ":revision": stable.revision } } },
      { Put: { TableName: this.ledgerTable,
        Item: { pk, sk: `PROVIDER_INPUTS_CURRENT#${record.runId}`,
          attestationId: record.attestationId, formFingerprint: record.formFingerprint },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName: this.ledgerTable,
        Item: { pk, sk: `PROVIDER_INPUTS#${record.runId}#${record.attestationId}`,
          candidateId: record.candidateId, runId: record.runId,
          jobKey: record.jobKey, leadId: record.leadId,
          leaseToken: record.leaseToken, consentVersion: record.consentVersion,
          postUrl: record.postUrl, formFingerprint: record.formFingerprint,
          capturedAtEpoch: record.capturedAtEpoch,
          expiresAtEpoch: record.expiresAtEpoch, materialsSha256,
          captureArtifactId, state: "attested",
          ...(record.files[0] ? { fileArtifactId: record.files[0].artifactId } : {}) },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Update: { TableName: this.ledgerTable,
        Key: providerAttemptKey(record.candidateId, record.runId,
          record.attestationId),
        UpdateExpression: "SET #state=:committed REMOVE approvalRecoveryPk, approvalRecoveryDue, recoveryLeaseToken",
        ConditionExpression: "#state=:pending AND candidateId=:candidate AND runId=:run AND leaseToken=:owner AND attestationId=:attestation AND captureArtifactId=:capture AND expiresAtEpoch>:now AND "
          + (record.files[0] ? "fileArtifactId=:file" : "attribute_not_exists(fileArtifactId)"),
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":pending": "pending", ":committed": "committed",
          ":candidate": record.candidateId, ":run": record.runId,
          ":owner": record.leaseToken,
          ":attestation": record.attestationId, ":capture": captureArtifactId,
          ":now": now,
          ...(record.files[0] ? { ":file": record.files[0].artifactId } : {}) } } },
    ];
    await this.db.send(new TransactWriteCommand({ TransactItems: checks }));
  }

  async loadCurrentRun(candidateIdInput: string, runIdInput: string): Promise<FactBackedRun | null> {
    return this.loadRun(candidateIdInput, runIdInput, true) as Promise<FactBackedRun | null>;
  }

  async loadPreIntentMaterialRun(candidateIdInput: string,
    runIdInput: string): Promise<PreIntentMaterialRun | null> {
    return this.loadRun(candidateIdInput, runIdInput, false) as Promise<PreIntentMaterialRun | null>;
  }

  private async loadRun(candidateIdInput: string, runIdInput: string,
    requireIntent: boolean): Promise<FactBackedRun | PreIntentMaterialRun | null> {
    const candidateId = uuid.parse(candidateIdInput); const runId = uuid.parse(runIdInput);
    const pk = `CANDIDATE#${candidateId}`; const now = this.nowEpoch();
    const [deleted, raw, consent, lease, action, permit] = await Promise.all([
      this.read(pk, "DELETED"), this.read(pk, `RUN#${runId}`),
      this.read(pk, `CONSENT#${runId}`), this.read(pk, "LEASE"),
      this.read(pk, `REVIEWED_FORM_ACTION#${runId}`),
      this.read(pk, `REAL_SUBMISSION_PERMIT#${runId}`),
    ]);
    const parsed = runSchema.safeParse(raw);
    if (deleted || !parsed.success || parsed.data.candidateId !== candidateId
      || parsed.data.runId !== runId || parsed.data.jobKey !== officialJobKey(parsed.data.job)) return null;
    const run = parsed.data;
    const intent = await this.read(pk, run.jobKey);
    if (consent?.runId !== runId || consent.version !== run.consentVersion
      || consent.state !== "granted" || consent.scope !== "apply-one-job"
      || lease?.runId !== runId || !uuid.safeParse(lease.ownerToken).success
      || !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= now
      || action?.state !== "reviewed" || action.candidateId !== candidateId
      || action.runId !== runId || action.jobKey !== run.jobKey
      || action.leadId !== run.leadId || action.consentVersion !== run.consentVersion
      || action.ownerToken !== lease.ownerToken || action.expiresAtEpoch <= now
      || !exactClassicGreenhousePost(action.postUrl, run.job.employerId,
        run.job.requisitionId)
      || permit?.state !== "approved" || permit.candidateId !== candidateId
      || permit.runId !== runId || permit.jobKey !== run.jobKey
      || permit.leadId !== run.leadId || permit.consentVersion !== run.consentVersion
      || !Number.isSafeInteger(permit.approvedAtEpoch)
      || permit.approvedAtEpoch > now || permit.expiresAtEpoch <= now
      || permit.expiresAtEpoch - permit.approvedAtEpoch > 900
      || action.taskDefinitionArn !== permit.taskDefinitionArn) return null;
    if (requireIntent) {
      if (intent?.state !== "submit_intent" || intent.runId !== runId
        || intent.ownerToken !== lease.ownerToken
        || intent.consentVersion !== run.consentVersion
        || !uuid.safeParse(intent.receiptArtifactId).success
        || intent.receiptSha256 !== undefined) return null;
    } else if (intent) return null;
    const lead = await this.read(`LEAD#${run.leadId}`, "VERIFIED");
    let leadFingerprint;
    try { leadFingerprint = officialLeadReviewFingerprint(lead); }
    catch { return null; }
    if (lead?.status !== "open" || lead.leadId !== run.leadId
      || lead.jobKey !== run.jobKey || lead.expiresAt <= now
      || lead.embeddedApplicationUrl !== undefined
      || leadFingerprint !== permit.reviewedLeadFingerprint
      || leadFingerprint !== action.reviewedLeadFingerprint
      || lead.canonicalUrl !== permit.reviewedPostingUrl) return null;
    const stable = await this.plans.loadStablePaidRows(run.subjectId);
    if (!stable) return null;
    let access;
    try { access = requireHostedAccess(run.subjectId,
      stable.rows.map(row => row.record), new Date(now * 1000)); }
    catch { return null; }
    if (access.kind === "free-grant" || !stable.rows.some(row =>
      row.sk === `ENTITLEMENT#${access.kind}#${access.sourceId}`)) return null;
    return { candidateId, runId, subjectId: run.subjectId,
      profileArtifactId: run.profileArtifactId, leaseToken: lease.ownerToken,
      consentVersion: run.consentVersion, leadId: run.leadId, job: run.job,
      ...(requireIntent ? { receiptArtifactId: intent!.receiptArtifactId } : {}),
      postUrl: action.postUrl,
      ...(run.reviewedFromRunId ? { reviewedFromRunId: run.reviewedFromRunId } : {}) };
  }

  async loadReviewedApprovalSource(candidateIdInput: string, sourceRunIdInput: string,
    retryRunIdInput: string): Promise<ReviewedApprovalSource | null> {
    const candidateId = uuid.parse(candidateIdInput);
    const sourceRunId = uuid.parse(sourceRunIdInput);
    const retryRunId = uuid.parse(retryRunIdInput);
    if (sourceRunId === retryRunId) return null;
    const pk = `CANDIDATE#${candidateId}`;
    const [deleted, sourceRaw, retryRaw, dispatch, sourceConsent] = await Promise.all([
      this.read(pk, "DELETED"), this.read(pk, `RUN#${sourceRunId}`),
      this.read(pk, `RUN#${retryRunId}`), this.read(pk, `DISPATCH#${sourceRunId}`),
      this.read(pk, `CONSENT#${sourceRunId}`),
    ]);
    const source = runSchema.safeParse(sourceRaw); const retry = runSchema.safeParse(retryRaw);
    if (deleted || !source.success || !retry.success
      || source.data.candidateId !== candidateId || retry.data.candidateId !== candidateId
      || source.data.runId !== sourceRunId || retry.data.runId !== retryRunId
      || retry.data.reviewedFromRunId !== sourceRunId
      || dispatch?.state !== "needs_human" || dispatch.runId !== sourceRunId
      || dispatch.reviewedRetryRunId !== retryRunId
      || sourceConsent?.runId !== sourceRunId
      || sourceConsent.version !== source.data.consentVersion
      || sourceConsent.state !== "granted" || sourceConsent.scope !== "apply-one-job"
      || source.data.subjectId !== retry.data.subjectId
      || source.data.leadId !== retry.data.leadId
      || source.data.jobKey !== retry.data.jobKey
      || source.data.consentVersion !== retry.data.consentVersion
      || source.data.jobKey !== officialJobKey(source.data.job)
      || retry.data.jobKey !== officialJobKey(retry.data.job)
      || source.data.profileArtifactId === retry.data.profileArtifactId) return null;
    return { candidateId, sourceRunId, reviewedRetryRunId: retryRunId,
      subjectId: source.data.subjectId, leadId: source.data.leadId,
      jobKey: source.data.jobKey, consentVersion: source.data.consentVersion,
      sourceProfileArtifactId: source.data.profileArtifactId,
      state: "needs_human" };
  }

  async loadExactAnswer(candidateIdInput: string, runIdInput: string,
    questionFingerprintInput: string): Promise<ExactQuestionAnswer | null> {
    const candidateId = uuid.parse(candidateIdInput); const runId = uuid.parse(runIdInput);
    const questionFingerprint = hex.parse(questionFingerprintInput);
    const pk = `CANDIDATE#${candidateId}`;
    if (await this.read(pk, "DELETED")) return null;
    // The approval writer uses an immutable run/prompt key. Query the narrow
    // private run partition, never accept a browser-selected approval pointer.
    const matches: Record<string, unknown>[] = [];
    let cursor: Record<string, unknown> | undefined;
    let scanned = 0;
    do {
      const page = await this.db.send(new QueryCommand({ TableName: this.ledgerTable,
        KeyConditionExpression: "pk=:pk AND begins_with(sk,:prefix)",
        ExpressionAttributeValues: { ":pk": pk,
          ":prefix": `QUESTION_APPROVAL#${runId}#` },
        ConsistentRead: true, Limit: 50,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}) }));
      scanned += page.Items?.length ?? 0;
      if (scanned > 100) throw new Error("Too many exact-question approvals");
      for (const item of page.Items ?? []) {
        if (item.questionFingerprint === questionFingerprint) matches.push(item);
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    if (matches.length !== 1) return null;
    const approvalRaw = matches[0];
    const promptId = uuid.safeParse(approvalRaw?.promptId).success
      ? approvalRaw!.promptId as string : "";
    if (!promptId) return null;
    const promptRaw = await this.read(pk, `QUESTION_PROMPT#${runId}#${promptId}`);
    const approval = approvalSchema.safeParse(approvalRaw);
    const prompt = promptSchema.safeParse(promptRaw);
    if (!approval.success || !prompt.success) return null;
    const a = approval.data; const p = prompt.data;
    const signed = signedPromptIdentity.safeParse(p.signedPayload);
    if (!signed.success) return null;
    const signedPayload = signed.data;
    const attesterKey = this.attesterKeys.get(p.attestedBy);
    let signatureValid = false;
    try { signatureValid = !!attesterKey && verify(null,
      canonicalQuestionPromptPayload(p.signedPayload), attesterKey,
      Buffer.from(p.signatureBase64, "base64"))
      && questionSnapshotDigest(signedPayload.snapshot) === p.snapshotSha256; }
    catch { return null; }
    if (!signatureValid || Object.entries({ candidateId: p.candidateId,
      runId: p.runId, promptId: p.promptId, jobKey: p.jobKey,
      leadId: p.leadId, reviewedLeadFingerprint: p.reviewedLeadFingerprint,
      formFingerprint: p.formFingerprint, questionFingerprint: p.questionFingerprint,
      snapshotSha256: p.snapshotSha256, leaseToken: p.leaseToken,
      consentVersion: p.consentVersion, attestedBy: p.attestedBy,
      capturedAtEpoch: p.capturedAtEpoch, expiresAtEpoch: p.expiresAtEpoch })
      .some(([field, value]) => signedPayload[field as keyof typeof signedPayload] !== value)) return null;
    if (a.candidateId !== candidateId || p.candidateId !== candidateId
      || a.runId !== runId || p.runId !== runId || a.promptId !== promptId
      || p.promptId !== promptId || a.questionFingerprint !== questionFingerprint
      || p.questionFingerprint !== questionFingerprint
      || a.jobKey !== p.jobKey || a.formFingerprint !== p.formFingerprint
      || a.leaseToken !== p.leaseToken || a.consentVersion !== p.consentVersion
      || a.createdAtEpoch < p.capturedAtEpoch || a.createdAtEpoch >= p.expiresAtEpoch
      || !this.attesterKeys.has(p.attestedBy)) return null;
    const bytes = await this.vault.readQuestionApproval(candidateId, a.answerArtifactId);
    try {
      if (bytes.byteLength < 1 || bytes.byteLength > 8_000
        || createHash("sha256").update(bytes).digest("hex") !== a.answerSha256) return null;
      const answer = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { promptId, candidateId, runId, jobKey: a.jobKey,
        leadId: p.leadId, reviewedLeadFingerprint: p.reviewedLeadFingerprint,
        formFingerprint: a.formFingerprint,
        questionFingerprint, leaseToken: a.leaseToken,
        consentVersion: a.consentVersion, state: "active",
        useScope: "this-run-only", answer, answerSha256: a.answerSha256 };
    } finally { bytes.fill(0); }
  }

  async putEncryptedManifest(candidateId: string, runId: string,
    artifactId: string, bytes: Uint8Array) {
    await this.vault.putApprovedForm(candidateId, runId, artifactId, bytes);
  }
  async readEncryptedManifestVerified(candidateId: string, runId: string,
    artifactId: string, sha256: string) {
    return this.vault.readApprovedFormVerified(candidateId, runId, artifactId, sha256);
  }

  async reserveManifestAttempt(value: ManifestVersionRecord): Promise<"created" | "existing"> {
    const record = recordSchema.parse(value);
    const pk = `CANDIDATE#${record.candidateId}`;
    const sk = `APPROVED_FORM_ATTEMPT#${record.runId}`;
    const now = this.nowEpoch();
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: "LEASE" },
          ConditionExpression: "runId=:run AND ownerToken=:owner AND expiresAt>:now",
          ExpressionAttributeValues: { ":run": record.runId, ":owner": record.leaseToken,
            ":now": now } } },
        { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: record.jobKey },
          ConditionExpression: "#state=:intent AND runId=:run AND ownerToken=:owner AND consentVersion=:version AND receiptArtifactId=:receipt AND attribute_not_exists(receiptSha256)",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":intent": "submit_intent", ":run": record.runId,
            ":owner": record.leaseToken, ":version": record.consentVersion,
            ":receipt": record.receiptArtifactId } } },
        { Put: { TableName: this.ledgerTable, Item: { pk, sk, ...record,
          state: "reserved", reservedAtEpoch: now },
          ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
      return "created";
    } catch (error) {
      if (!conditional(error)) throw error;
      const [attempt, version, deleted, lease, intent] = await Promise.all([
        this.read(pk, sk), this.read(pk, `APPROVED_FORM_MANIFEST#${record.runId}`),
        this.read(pk, "DELETED"), this.read(pk, "LEASE"), this.read(pk, record.jobKey),
      ]);
      if (deleted || !attempt || !["reserved", "committed"].includes(attempt.state)
        || lease?.runId !== record.runId || lease.ownerToken !== record.leaseToken
        || lease.expiresAt <= this.nowEpoch()
        || intent?.state !== "submit_intent" || intent.runId !== record.runId
        || intent.ownerToken !== record.leaseToken
        || intent.receiptArtifactId !== record.receiptArtifactId
        || intent.receiptSha256 !== undefined
        || Object.entries(record).some(([field, item]) =>
          JSON.stringify(attempt[field]) !== JSON.stringify(item))
        || (version && (version.artifactId !== record.artifactId
          || version.sha256 !== record.sha256))) {
        throw new ManifestVersionRejectedError("Manifest attempt conflict");
      }
      return "existing";
    }
  }

  /** Scheduled trusted cleanup only. The attempt is tombstoned before object
   * deletion; a concurrent commit conditions on state=reserved and loses. */
  async reconcileStaleManifestAttempt(candidateIdInput: string,
    runIdInput: string): Promise<"pending" | "committed" | "cleaned"> {
    const candidateId = uuid.parse(candidateIdInput);
    const runId = uuid.parse(runIdInput);
    const pk = `CANDIDATE#${candidateId}`;
    const key = `APPROVED_FORM_ATTEMPT#${runId}`;
    const attempt = await this.read(pk, key);
    if (!attempt) return "cleaned";
    const artifactId = uuid.safeParse(attempt.artifactId);
    if (!artifactId.success || attempt.runId !== runId
      || attempt.candidateId !== candidateId) throw new Error("Manifest attempt identity changed");
    const version = await this.read(pk, `APPROVED_FORM_MANIFEST#${runId}`);
    if (version) {
      if (version.artifactId !== artifactId.data || version.sha256 !== attempt.sha256) {
        throw new Error("Manifest version and attempt disagree");
      }
      return "committed";
    }
    if (attempt.state === "abandoned") {
      await this.vault.deleteApprovedForm(candidateId, runId, artifactId.data);
      return "cleaned";
    }
    const now = this.nowEpoch();
    if (attempt.state !== "reserved" || !Number.isSafeInteger(attempt.reservedAtEpoch)
      || now - attempt.reservedAtEpoch < 3600) return "pending";
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.ledgerTable,
          Key: { pk, sk: `APPROVED_FORM_MANIFEST#${runId}` },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: "LEASE" },
          ConditionExpression: "attribute_not_exists(pk) OR runId<>:run OR expiresAt<=:now",
          ExpressionAttributeValues: { ":run": runId, ":now": now } } },
        { Update: { TableName: this.ledgerTable, Key: { pk, sk: key },
          UpdateExpression: "SET #state=:abandoned, abandonedAtEpoch=:now",
          ConditionExpression: "#state=:reserved AND artifactId=:artifact AND reservedAtEpoch<=:stale",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":reserved": "reserved",
            ":abandoned": "abandoned", ":artifact": artifactId.data,
            ":now": now, ":stale": now - 3600 } } },
      ] }));
    } catch (error) {
      if (!conditional(error)) throw error;
      const latest = await this.read(pk, key);
      if (latest?.state !== "abandoned" || latest.artifactId !== artifactId.data) return "pending";
    }
    await this.vault.deleteApprovedForm(candidateId, runId, artifactId.data);
    return "cleaned";
  }

  async commitManifestVersion(value: ManifestVersionRecord): Promise<void> {
    const record = recordSchema.parse(value);
    const profileBytes = await this.vault.read(record.candidateId, record.profileArtifactId);
    try {
      if (createHash("sha256").update(profileBytes).digest("hex") !== record.profileSha256) {
        throw new ManifestVersionRejectedError("Approved profile revision changed");
      }
    } finally { profileBytes.fill(0); }
    const manifestBytes = await this.vault.readApprovedFormVerified(record.candidateId,
      record.runId, record.artifactId, record.sha256);
    try {
      const manifest = z.object({ candidateId: uuid, runId: uuid,
        leaseToken: uuid, jobKey: jobKeySchema, leadId: uuid,
        consentVersion: z.number().int().positive(), postUrl: z.url(),
        answers: z.array(z.object({ name: fieldName, value: z.string().max(16_384) })).min(1).max(100),
        providerTokens: z.array(z.object({ name: fieldName,
          value: z.string().min(1).max(4096).refine(value =>
            !/[\u0000-\u001f\u007f]/.test(value)) })).max(20),
        files: z.array(z.object({ name: fieldName, filename: safeFilename,
          contentType: z.literal("application/pdf"), sha256: hex })).max(1),
        cookie: z.never().optional() }).strict().parse(JSON.parse(manifestBytes.toString("utf8")));
      if (manifest.candidateId !== record.candidateId || manifest.runId !== record.runId
        || manifest.leaseToken !== record.leaseToken || manifest.jobKey !== record.jobKey
        || manifest.leadId !== record.leadId || manifest.consentVersion !== record.consentVersion
        || manifest.postUrl !== record.postUrl
        || new Set([...manifest.answers, ...manifest.providerTokens, ...manifest.files]
          .map(item => item.name)).size !== manifest.answers.length
          + manifest.providerTokens.length + manifest.files.length
        || (record.providerMaterials
          ? createHash("sha256").update(JSON.stringify({ providerTokens: manifest.providerTokens,
            files: manifest.files })).digest("hex") !== record.providerMaterials.sha256
            || Boolean(record.providerMaterials.fileArtifactId) !== (manifest.files.length === 1)
          : manifest.providerTokens.length > 0 || manifest.files.length > 0)) {
        throw new ManifestVersionRejectedError("Encrypted manifest binding changed");
      }
    } finally { manifestBytes.fill(0); }
    const current = await this.loadCurrentRun(record.candidateId, record.runId);
    if (!current || current.subjectId !== record.subjectId
      || current.profileArtifactId !== record.profileArtifactId
      || current.leaseToken !== record.leaseToken
      || current.leadId !== record.leadId
      || current.receiptArtifactId !== record.receiptArtifactId
      || current.consentVersion !== record.consentVersion
      || current.postUrl !== record.postUrl
      || officialJobKey(current.job) !== record.jobKey) {
      throw new ManifestVersionRejectedError("Current run changed before manifest commit");
    }
    const now = this.nowEpoch();
    if (record.providerMaterials
      && (record.providerMaterials.capturedAtEpoch > now
        || record.providerMaterials.expiresAtEpoch <= now
        || record.providerMaterials.expiresAtEpoch
          - record.providerMaterials.capturedAtEpoch > 600)) {
      throw new ManifestVersionRejectedError("Provider material attestation expired");
    }
    const pk = `CANDIDATE#${record.candidateId}`;
    const [action, permit, lead] = await Promise.all([
      this.read(pk, `REVIEWED_FORM_ACTION#${record.runId}`),
      this.read(pk, `REAL_SUBMISSION_PERMIT#${record.runId}`),
      this.read(`LEAD#${record.leadId}`, "VERIFIED"),
    ]);
    let leadFingerprint;
    try { leadFingerprint = officialLeadReviewFingerprint(lead); }
    catch { throw new ManifestVersionRejectedError("Official job changed"); }
    if (!permit || !action?.taskDefinitionArn || action.taskDefinitionArn !== permit.taskDefinitionArn
      || !Number.isSafeInteger(permit.approvedAtEpoch)
      || permit.approvedAtEpoch > now || permit.expiresAtEpoch <= now
      || permit.expiresAtEpoch - permit.approvedAtEpoch > 900
      || lead?.status !== "open" || lead.leadId !== record.leadId
      || lead.jobKey !== record.jobKey || lead.expiresAt <= now
      || lead.embeddedApplicationUrl !== undefined
      || leadFingerprint !== permit.reviewedLeadFingerprint
      || leadFingerprint !== action.reviewedLeadFingerprint
      || lead.canonicalUrl !== permit.reviewedPostingUrl) {
      throw new ManifestVersionRejectedError("One-run permit changed");
    }
    const stable = await this.plans.loadStablePaidRows(record.subjectId);
    if (!stable) throw new ManifestVersionRejectedError("Paid access changed");
    let access;
    try { access = requireHostedAccess(record.subjectId,
      stable.rows.map(row => row.record), new Date(now * 1000)); }
    catch { throw new ManifestVersionRejectedError("Paid access unavailable"); }
    const entitlement = stable.rows.find(row => row.sk ===
      `ENTITLEMENT#${access.kind}#${access.sourceId}`);
    if (!entitlement || access.kind === "free-grant"
      || entitlement.sk !== hostedEntitlementStorageKey(entitlement.record)) {
      throw new ManifestVersionRejectedError("Paid access unavailable");
    }
    const checks: NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]>["TransactItems"] = [];
    const check = (sk: string, expression: string, values: Record<string, unknown>,
      names?: Record<string, string>) => checks.push({ ConditionCheck: {
        TableName: this.ledgerTable, Key: { pk, sk }, ConditionExpression: expression,
        ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
        ...(names ? { ExpressionAttributeNames: names } : {}) } });
    checks.push({ ConditionCheck: { TableName: this.ledgerTable, Key: { pk, sk: "DELETED" },
      ConditionExpression: "attribute_not_exists(pk)" } });
    check(`RUN#${record.runId}`,
      "candidateId=:candidate AND runId=:run AND subjectId=:subject AND leadId=:lead AND jobKey=:job AND profileArtifactId=:profile AND consentVersion=:version"
        + (current.reviewedFromRunId ? " AND reviewedFromRunId=:source" : " AND attribute_not_exists(reviewedFromRunId)"),
      { ":candidate": record.candidateId, ":run": record.runId,
        ":subject": record.subjectId, ":lead": record.leadId,
        ":job": record.jobKey, ":profile": record.profileArtifactId,
        ":version": record.consentVersion,
        ...(current.reviewedFromRunId ? { ":source": current.reviewedFromRunId } : {}) });
    check(`PROFILE#${record.profileArtifactId}`,
      "candidateId=:candidate AND artifactId=:artifact AND subjectId=:subject AND #status=:verified AND applicationProfileReady=:ready",
      { ":candidate": record.candidateId, ":artifact": record.profileArtifactId,
        ":subject": record.subjectId, ":verified": "verified", ":ready": true },
      { "#status": "status" });
    check(`CONSENT#${record.runId}`,
      "runId=:run AND version=:version AND #state=:granted AND #scope=:scope",
      { ":run": record.runId, ":version": record.consentVersion,
        ":granted": "granted", ":scope": "apply-one-job" },
      { "#state": "state", "#scope": "scope" });
    check("LEASE", "runId=:run AND ownerToken=:owner AND expiresAt>:now",
      { ":run": record.runId, ":owner": record.leaseToken, ":now": now });
    check(`REVIEWED_FORM_ACTION#${record.runId}`,
      "candidateId=:candidate AND runId=:run AND leadId=:lead AND jobKey=:job AND postUrl=:url AND ownerToken=:owner AND consentVersion=:version AND taskDefinitionArn=:task AND reviewedLeadFingerprint=:fingerprint AND #state=:reviewed AND expiresAtEpoch>:now",
      { ":candidate": record.candidateId, ":run": record.runId,
        ":lead": record.leadId, ":job": record.jobKey,
        ":url": record.postUrl, ":owner": record.leaseToken,
        ":version": record.consentVersion, ":task": action.taskDefinitionArn,
        ":fingerprint": leadFingerprint,
        ":reviewed": "reviewed", ":now": now },
      { "#state": "state" });
    check(`REAL_SUBMISSION_PERMIT#${record.runId}`,
      "candidateId=:candidate AND runId=:run AND leadId=:lead AND jobKey=:job AND consentVersion=:version AND taskDefinitionArn=:task AND approvedAtEpoch=:approvedAt AND reviewedLeadFingerprint=:fingerprint AND reviewedPostingUrl=:posting AND #state=:approved AND expiresAtEpoch>:now AND expiresAtEpoch<=:maxExpiry",
      { ":candidate": record.candidateId, ":run": record.runId,
        ":lead": record.leadId, ":job": record.jobKey,
        ":version": record.consentVersion, ":task": permit.taskDefinitionArn,
        ":fingerprint": leadFingerprint, ":posting": lead.canonicalUrl,
        ":approvedAt": permit.approvedAtEpoch, ":approved": "approved",
        ":now": now, ":maxExpiry": permit.approvedAtEpoch + 900 },
      { "#state": "state" });
    checks.push({ ConditionCheck: { TableName: this.ledgerTable,
      Key: { pk: `LEAD#${record.leadId}`, sk: "VERIFIED" },
      ConditionExpression: "#status=:open AND leadId=:lead AND jobKey=:job AND canonicalUrl=:posting AND provenance=:provenance AND sourceKey=:source AND expiresAt>:now AND attribute_not_exists(embeddedApplicationUrl)",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":open": "open", ":lead": record.leadId,
        ":job": record.jobKey, ":posting": lead.canonicalUrl,
        ":provenance": lead.provenance, ":source": lead.sourceKey, ":now": now } } });
    check(record.jobKey,
      "#state=:intent AND runId=:run AND ownerToken=:owner AND consentVersion=:version AND receiptArtifactId=:receipt AND attribute_not_exists(receiptSha256)",
      { ":intent": "submit_intent", ":run": record.runId,
        ":owner": record.leaseToken, ":version": record.consentVersion,
        ":receipt": record.receiptArtifactId }, { "#state": "state" });
    if (record.providerMaterials) {
      const materials = record.providerMaterials;
      check(`PROVIDER_INPUTS#${record.runId}#${materials.attestationId}`,
        "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND leaseToken=:owner AND consentVersion=:version AND postUrl=:url AND formFingerprint=:form AND materialsSha256=:digest AND capturedAtEpoch=:captured AND expiresAtEpoch=:expiry AND expiresAtEpoch>:now AND #state=:attested"
          + (materials.fileArtifactId ? " AND fileArtifactId=:file" : " AND attribute_not_exists(fileArtifactId)"),
        { ":candidate": record.candidateId, ":run": record.runId,
          ":job": record.jobKey, ":lead": record.leadId,
          ":owner": record.leaseToken, ":version": record.consentVersion,
          ":url": record.postUrl, ":form": record.formFingerprint,
          ":digest": materials.sha256, ":captured": materials.capturedAtEpoch,
          ":expiry": materials.expiresAtEpoch, ":now": now, ":attested": "attested",
          ...(materials.fileArtifactId ? { ":file": materials.fileArtifactId } : {}) },
        { "#state": "state" });
    }
    if (current.reviewedFromRunId) {
      const source = await this.loadReviewedApprovalSource(record.candidateId,
        current.reviewedFromRunId, record.runId);
      if (!source) throw new ManifestVersionRejectedError("Reviewed retry source changed");
      check(`RUN#${source.sourceRunId}`,
        "candidateId=:candidate AND runId=:source AND subjectId=:subject AND leadId=:lead AND jobKey=:job AND profileArtifactId=:oldProfile AND consentVersion=:version",
        { ":candidate": record.candidateId, ":source": source.sourceRunId,
          ":subject": record.subjectId, ":lead": record.leadId,
          ":job": record.jobKey, ":oldProfile": source.sourceProfileArtifactId,
          ":version": record.consentVersion });
      check(`DISPATCH#${source.sourceRunId}`,
        "runId=:source AND reviewedRetryRunId=:retry AND #state=:human",
        { ":source": source.sourceRunId, ":retry": record.runId,
          ":human": "needs_human" }, { "#state": "state" });
      check(`CONSENT#${source.sourceRunId}`,
        "runId=:source AND version=:version AND #state=:granted AND #scope=:scope",
        { ":source": source.sourceRunId, ":version": record.consentVersion,
          ":granted": "granted", ":scope": "apply-one-job" },
        { "#state": "state", "#scope": "scope" });
    }
    for (const item of record.approvedQuestions) {
      if (item.sourceRunId !== record.runId
        && item.sourceRunId !== current.reviewedFromRunId) {
        throw new ManifestVersionRejectedError("Approval source run changed");
      }
      const answer = await this.loadExactAnswer(record.candidateId,
        item.sourceRunId, item.questionFingerprint);
      if (!answer || answer.promptId !== item.promptId
        || answer.leaseToken !== item.sourceLeaseToken
        || answer.consentVersion !== item.sourceConsentVersion
        || answer.answerSha256 !== item.answerSha256
        || answer.leadId !== record.leadId
        || answer.reviewedLeadFingerprint !== item.reviewedLeadFingerprint
        || answer.reviewedLeadFingerprint !== leadFingerprint
        || answer.formFingerprint !== record.formFingerprint) {
        throw new ManifestVersionRejectedError("Exact answer changed");
      }
      check(`QUESTION_PROMPT#${item.sourceRunId}#${item.promptId}`,
        "candidateId=:candidate AND runId=:source AND promptId=:prompt AND jobKey=:job AND leadId=:lead AND reviewedLeadFingerprint=:fingerprint AND formFingerprint=:form AND questionFingerprint=:question AND leaseToken=:owner AND consentVersion=:version AND #state=:human",
        { ":candidate": record.candidateId, ":source": item.sourceRunId,
          ":prompt": item.promptId, ":job": record.jobKey,
          ":lead": record.leadId, ":fingerprint": leadFingerprint,
          ":form": record.formFingerprint, ":question": item.questionFingerprint,
          ":owner": item.sourceLeaseToken, ":version": item.sourceConsentVersion,
          ":human": "needs_human" }, { "#state": "state" });
      check(`QUESTION_APPROVAL#${item.sourceRunId}#${item.promptId}`,
        "candidateId=:candidate AND runId=:source AND promptId=:prompt AND jobKey=:job AND formFingerprint=:form AND questionFingerprint=:question AND answerSha256=:answer AND leaseToken=:owner AND consentVersion=:version AND useScope=:scope AND #state=:active",
        { ":candidate": record.candidateId, ":source": item.sourceRunId,
          ":prompt": item.promptId, ":job": record.jobKey,
          ":form": record.formFingerprint, ":question": item.questionFingerprint,
          ":answer": item.answerSha256, ":owner": item.sourceLeaseToken,
          ":version": item.sourceConsentVersion, ":scope": "this-run-only",
          ":active": "active" }, { "#state": "state" });
    }
    checks.push({ ConditionCheck: { TableName: this.entitlementTable,
      Key: { pk: entitlement.pk, sk: entitlement.sk },
      ConditionExpression: "#record=:record",
      ExpressionAttributeNames: { "#record": "record" },
      ExpressionAttributeValues: { ":record": entitlement.record } } });
    checks.push({ ConditionCheck: { TableName: this.entitlementTable,
      Key: { pk: entitlement.pk, sk: entitlementStateKey },
      ConditionExpression: "revision=:revision",
      ExpressionAttributeValues: { ":revision": stable.revision } } });
    checks.push({ Update: { TableName: this.ledgerTable,
      Key: { pk, sk: `APPROVED_FORM_ATTEMPT#${record.runId}` },
      UpdateExpression: "SET #state=:committed, committedAtEpoch=:now",
      ConditionExpression: "#state=:reserved AND artifactId=:artifact AND sha256=:digest AND leaseToken=:owner AND receiptArtifactId=:receipt",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":reserved": "reserved", ":committed": "committed",
        ":artifact": record.artifactId, ":digest": record.sha256,
        ":owner": record.leaseToken, ":receipt": record.receiptArtifactId,
        ":now": now } } });
    checks.push({ Put: { TableName: this.ledgerTable,
      Item: { pk, sk: `APPROVED_FORM_MANIFEST#${record.runId}`, ...record,
        entitlementRevision: stable.revision, entitlementKey: entitlement.sk,
        createdAtEpoch: now },
      ConditionExpression: "attribute_not_exists(pk)" } });
    if (checks.length > 100) throw new ManifestVersionRejectedError("Too many approval checks");
    try { await this.db.send(new TransactWriteCommand({ TransactItems: checks })); }
    catch (error) {
      if (conditional(error)) {
        // A lost response may have committed. A create-only winner is safe to
        // report only when both durable rows exactly match this attempt.
        const [attempt, version] = await Promise.all([
          this.read(pk, `APPROVED_FORM_ATTEMPT#${record.runId}`),
          this.read(pk, `APPROVED_FORM_MANIFEST#${record.runId}`),
        ]);
        if (attempt?.state === "committed" && version
          && Object.entries(record).every(([field, item]) =>
            JSON.stringify(attempt[field]) === JSON.stringify(item)
            && JSON.stringify(version[field]) === JSON.stringify(item))) return;
        throw new ManifestVersionRejectedError("Manifest version rejected");
      }
      throw error;
    }
  }
}

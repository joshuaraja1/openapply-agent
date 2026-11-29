import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey } from "./durable-journal.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";
import { hostedEntitlementSchema, hostedEntitlementStorageKey,
  requireHostedAccess } from "../hosted/entitlement.js";
import { entitlementRevisionSchema, entitlementStateKey } from "../hosted/entitlement-state.js";
import type { TrustedPostBinding } from "./trusted-employer-post.js";

const uuid = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const taskInstanceArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);
/** Leave room for the transaction round trip and a bounded one-shot POST. */
const MIN_PROVIDER_REMAINING_SECONDS = 30;
const reviewerArn = z.string().regex(
  /^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const bindingSchema = z.object({
  candidateId: uuid, runId: uuid, subjectId: z.string().min(1).max(128),
  leaseToken: uuid, receiptArtifactId: uuid,
  approvedFormArtifactId: uuid, approvedFormSha256: digest,
  leadId: uuid, reviewedLeadFingerprint: digest,
  leadVerifiedAtEpoch: z.number().int().nonnegative(),
  consentVersion: z.number().int().positive(), taskDefinitionArn: taskArn,
  taskArn: taskInstanceArn,
  permitApprovedBy: reviewerArn, formActionApprovedBy: reviewerArn,
  permitReviewedPostingUrl: z.url(),
  permitApprovedAtEpoch: z.number().int().nonnegative(),
  formActionReviewedAtEpoch: z.number().int().nonnegative(),
  postUrl: z.url(), job: z.object({ provider: z.string().min(1),
    employerId: z.string().min(1), requisitionId: z.string().min(1) }),
  entitlement: z.object({ pk: z.string(), sk: z.string(),
    record: hostedEntitlementSchema }),
  entitlementRevision: entitlementRevisionSchema,
});
const manifestRow = z.object({ pk: z.string(), sk: z.string(), version: z.literal(1),
  artifactId: uuid, sha256: digest, candidateId: uuid, runId: uuid,
  subjectId: z.string().min(1).max(128), jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid, receiptArtifactId: uuid, leaseToken: uuid,
  consentVersion: z.number().int().positive(), postUrl: z.url(),
  profileArtifactId: uuid, profileSha256: digest, formFingerprint: digest,
  approvedQuestions: z.array(z.unknown()),
  entitlementRevision: uuid, entitlementKey: z.string().min(1),
  createdAtEpoch: z.number().int().positive(),
  providerMaterials: z.object({ attestationId: uuid, sha256: digest,
    fileArtifactId: uuid.optional(), capturedAtEpoch: z.number().int().nonnegative(),
    expiresAtEpoch: z.number().int().positive() }).optional() });
const providerRow = z.object({ pk: z.string(), sk: z.string(),
  candidateId: uuid, runId: uuid, jobKey: z.string(), leadId: uuid,
  leaseToken: uuid, consentVersion: z.number().int().positive(),
  postUrl: z.url(), formFingerprint: digest, materialsSha256: digest,
  capturedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(),
  captureArtifactId: uuid, fileArtifactId: uuid.optional(),
  state: z.literal("attested") });
const providerPointer = z.object({ pk: z.string(), sk: z.string(),
  attestationId: uuid, formFingerprint: digest });

function conditionalFailure(error: unknown): boolean {
  const value = error as { name?: string; CancellationReasons?: { Code?: string }[] } | null;
  if (value?.name === "ConditionalCheckFailedException") return true;
  if (value?.name !== "TransactionCanceledException" || !Array.isArray(value.CancellationReasons)) {
    return false;
  }
  const codes = value.CancellationReasons.map(reason => reason.Code);
  return codes.includes("ConditionalCheckFailed")
    && codes.every(code => code === "ConditionalCheckFailed" || code === "None");
}

/** Durable, non-expiring claim for the one employer POST. A successful claim
 * never gets released, including after a timeout, crash, or invalid receipt.
 * This adapter is deliberately unwired until the browser has enforced egress. */
export class DynamoTrustedOneSendClaim {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, private readonly entitlementTable: string,
    private readonly clock: () => number = Date.now) {
    if (!table.trim() || !entitlementTable.trim() || table === entitlementTable) {
      throw new Error("Separate run ledger and entitlement tables are required");
    }
  }

  async claimOneSend(input: TrustedPostBinding): Promise<boolean> {
    const binding = bindingSchema.parse(input);
    const candidateId = binding.candidateId.toLowerCase();
    const runId = binding.runId.toLowerCase();
    const leaseToken = binding.leaseToken.toLowerCase();
    const receiptArtifactId = binding.receiptArtifactId.toLowerCase();
    const leadId = binding.leadId.toLowerCase();
    const jobKey = officialJobKey(binding.job);
    if (binding.job.provider.toLowerCase() !== "greenhouse") {
      throw new Error("Trusted one-send claim requires Greenhouse");
    }
    const url = new URL(binding.postUrl);
    if (url.protocol !== "https:" || !["boards.greenhouse.io", "job-boards.greenhouse.io"]
      .includes(url.hostname.toLowerCase()) || url.username || url.password || url.port
      || url.search || url.hash
      || !/^[a-zA-Z0-9_-]{1,80}$/.test(binding.job.employerId)
      || !/^\d{1,20}$/.test(binding.job.requisitionId)
      || url.pathname !== `/${binding.job.employerId}/jobs/${binding.job.requisitionId}/apply`) {
      throw new Error("Trusted employer POST destination is unavailable");
    }
    let now = Math.floor(this.clock() / 1000);
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Current time is unavailable");
    const exactEntitlement = binding.entitlement;
    if (exactEntitlement.pk !== `SUBJECT#${binding.subjectId}`
      || exactEntitlement.record.subjectId !== binding.subjectId
      || exactEntitlement.sk !== hostedEntitlementStorageKey(exactEntitlement.record)) return false;
    try {
      const access = requireHostedAccess(binding.subjectId,
        [exactEntitlement.record], new Date(now * 1000));
      if (access.kind === "free-grant") return false;
      if (exactEntitlement.sk !== `ENTITLEMENT#${access.kind}#${access.sourceId}`) return false;
    } catch { return false; }
    if (binding.permitApprovedAtEpoch > now
      || binding.permitApprovedAtEpoch > Number.MAX_SAFE_INTEGER - 900
      || binding.formActionReviewedAtEpoch > now
      || binding.formActionReviewedAtEpoch > Number.MAX_SAFE_INTEGER - 900
      || binding.formActionReviewedAtEpoch < binding.permitApprovedAtEpoch) return false;
    const pk = `CANDIDATE#${candidateId}`;
    const leadResult = await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" }, ConsistentRead: true }));
    const lead = leadResult.Item;
    let fingerprint: string;
    try {
      fingerprint = officialLeadReviewFingerprint(lead);
      if (officialJobKey(lead?.job) !== jobKey) return false;
    }
    catch { return false; }
    if (lead?.status !== "open" || lead.leadId !== leadId || lead.jobKey !== jobKey
      || lead.embeddedApplicationUrl !== undefined
      || lead.canonicalUrl !== binding.permitReviewedPostingUrl
      || lead.expiresAt <= now || fingerprint !== binding.reviewedLeadFingerprint
      || lead.verifiedAtEpoch !== binding.leadVerifiedAtEpoch
      || !lead.sourceKey || !lead.provenance) return false;

    const read = async (sk: string) => (await this.db.send(new GetCommand({
      TableName: this.table, Key: { pk, sk }, ConsistentRead: true,
    }))).Item;
    const manifest = manifestRow.safeParse(await read(`APPROVED_FORM_MANIFEST#${runId}`));
    if (!manifest.success) return false;
    const form = manifest.data;
    if (form.pk !== pk || form.sk !== `APPROVED_FORM_MANIFEST#${runId}`
      || form.candidateId !== candidateId || form.runId !== runId
      || form.subjectId !== binding.subjectId || form.jobKey !== jobKey
      || form.leadId !== leadId || form.receiptArtifactId !== receiptArtifactId
      || form.leaseToken !== leaseToken || form.consentVersion !== binding.consentVersion
      || form.postUrl !== binding.postUrl
      || form.artifactId !== binding.approvedFormArtifactId
      || form.sha256 !== binding.approvedFormSha256
      || form.entitlementRevision !== binding.entitlementRevision
      || form.entitlementKey !== exactEntitlement.sk
      || form.createdAtEpoch > now) return false;
    const material = form.providerMaterials;
    if (material && (material.capturedAtEpoch > now || material.expiresAtEpoch <= now
      || material.expiresAtEpoch - material.capturedAtEpoch > 600)) return false;
    const pointerKey = `PROVIDER_INPUTS_CURRENT#${runId}`;
    const pointerRaw = await read(pointerKey);
    let provider: z.infer<typeof providerRow> | undefined;
    if (material) {
      const pointer = providerPointer.safeParse(pointerRaw);
      if (!pointer.success || pointer.data.pk !== pk || pointer.data.sk !== pointerKey
        || pointer.data.attestationId !== material.attestationId
        || pointer.data.formFingerprint !== form.formFingerprint) return false;
      const providerKey = `PROVIDER_INPUTS#${runId}#${material.attestationId}`;
      const parsed = providerRow.safeParse(await read(providerKey));
      if (!parsed.success) return false;
      provider = parsed.data;
      if (provider.pk !== pk || provider.sk !== providerKey
        || provider.candidateId !== candidateId || provider.runId !== runId
        || provider.jobKey !== jobKey || provider.leadId !== leadId
        || provider.leaseToken !== leaseToken || provider.consentVersion !== binding.consentVersion
        || provider.postUrl !== binding.postUrl
        || provider.formFingerprint !== form.formFingerprint
        || provider.materialsSha256 !== material.sha256
        || provider.capturedAtEpoch !== material.capturedAtEpoch
        || provider.expiresAtEpoch !== material.expiresAtEpoch
        || provider.fileArtifactId !== material.fileArtifactId) return false;
    } else if (pointerRaw) return false;

    // Sample immediately before Dynamo evaluates every fence in one transaction.
    const claimNow = Math.floor(this.clock() / 1000);
    if (!Number.isSafeInteger(claimNow) || claimNow < now
      || claimNow > Number.MAX_SAFE_INTEGER - MIN_PROVIDER_REMAINING_SECONDS
      || (material && material.expiresAtEpoch <= claimNow + MIN_PROVIDER_REMAINING_SECONDS)) return false;
    now = claimNow;

    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: `RUN#${runId}` },
          ConditionExpression: "candidateId=:candidate AND runId=:run AND subjectId=:subject AND jobKey=:job AND leadId=:lead AND consentVersion=:version",
          ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
            ":subject": binding.subjectId, ":job": jobKey, ":lead": leadId,
            ":version": binding.consentVersion } } },
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: `TASK#${runId}` },
          ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:started AND realSubmission=:real AND taskDefinitionArn=:task AND taskArn=:taskInstance",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
            ":started": "started", ":real": true, ":task": binding.taskDefinitionArn,
            ":taskInstance": binding.taskArn } } },
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: `DISPATCH#${runId}` },
          ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:launched",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
            ":launched": "launched" } } },
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: `CONSENT#${runId}` },
          ConditionExpression: "runId=:run AND version=:version AND #state=:granted",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":run": runId, ":version": binding.consentVersion,
            ":granted": "granted" } } },
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: "LEASE" },
          ConditionExpression: "ownerToken=:owner AND runId=:run AND expiresAt>:now",
          ExpressionAttributeValues: { ":owner": leaseToken, ":run": runId, ":now": now } } },
        { ConditionCheck: { TableName: this.table,
          Key: { pk, sk: `REAL_SUBMISSION_PERMIT#${runId}` },
          ConditionExpression: "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND reviewedPostingUrl=:canonical AND reviewedLeadFingerprint=:fingerprint AND consentVersion=:version AND taskDefinitionArn=:task AND approvedBy=:reviewer AND approvedAtEpoch=:approvedAt AND approvedAtEpoch<=:now AND #state=:approved AND expiresAtEpoch>:now AND expiresAtEpoch<=:maxExpiry",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
            ":job": jobKey, ":lead": leadId, ":fingerprint": fingerprint,
            ":version": binding.consentVersion, ":task": binding.taskDefinitionArn,
            ":reviewer": binding.permitApprovedBy,
            ":canonical": binding.permitReviewedPostingUrl,
            ":approvedAt": binding.permitApprovedAtEpoch,
            ":approved": "approved", ":now": now,
            ":maxExpiry": binding.permitApprovedAtEpoch + 900 } } },
        { ConditionCheck: { TableName: this.table,
          Key: { pk, sk: `REVIEWED_FORM_ACTION#${runId}` },
          ConditionExpression: "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND postUrl=:url AND reviewedLeadFingerprint=:fingerprint AND consentVersion=:version AND taskDefinitionArn=:task AND ownerToken=:owner AND approvedBy=:reviewer AND reviewedAtEpoch=:reviewedAt AND reviewedAtEpoch<=:now AND #state=:reviewed AND expiresAtEpoch>:now AND expiresAtEpoch<=:maxExpiry",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
            ":job": jobKey, ":lead": leadId, ":url": binding.postUrl,
            ":fingerprint": fingerprint, ":version": binding.consentVersion,
            ":task": binding.taskDefinitionArn, ":owner": leaseToken,
            ":reviewer": binding.formActionApprovedBy,
            ":reviewedAt": binding.formActionReviewedAtEpoch,
            ":reviewed": "reviewed", ":now": now,
            ":maxExpiry": binding.formActionReviewedAtEpoch + 900 } } },
        { ConditionCheck: { TableName: this.table,
          Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" },
          ConditionExpression: "#status=:open AND leadId=:lead AND #jobIdentity=:jobIdentity AND jobKey=:job AND sourceKey=:source AND canonicalUrl=:canonical AND provenance=:provenance AND verifiedAtEpoch=:verified AND expiresAt>:now AND attribute_not_exists(embeddedApplicationUrl)",
          ExpressionAttributeNames: { "#status": "status", "#jobIdentity": "job" },
          ExpressionAttributeValues: { ":open": "open", ":job": jobKey,
            ":lead": leadId, ":jobIdentity": lead.job,
            ":source": lead.sourceKey, ":canonical": lead.canonicalUrl,
            ":provenance": lead.provenance, ":verified": lead.verifiedAtEpoch,
            ":now": now } } },
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: jobKey },
          ConditionExpression: "#state=:intent AND runId=:run AND ownerToken=:owner AND consentVersion=:version AND receiptArtifactId=:artifact AND attribute_not_exists(receiptSha256)",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":intent": "submit_intent", ":run": runId,
            ":owner": leaseToken, ":version": binding.consentVersion,
            ":artifact": receiptArtifactId } } },
        { ConditionCheck: { TableName: this.table,
          Key: { pk, sk: `APPROVED_FORM_MANIFEST#${runId}` },
          ConditionExpression: "#version=:manifestVersion AND artifactId=:formArtifact AND sha256=:formSha AND candidateId=:candidate AND runId=:run AND subjectId=:subject AND jobKey=:job AND leadId=:lead AND receiptArtifactId=:receipt AND leaseToken=:owner AND consentVersion=:consent AND postUrl=:url AND profileArtifactId=:profile AND profileSha256=:profileSha AND formFingerprint=:formFingerprint AND approvedQuestions=:questions AND entitlementRevision=:entitlementRevision AND entitlementKey=:entitlementKey AND createdAtEpoch=:created AND createdAtEpoch<=:now"
            + (material ? " AND providerMaterials=:materials" : " AND attribute_not_exists(providerMaterials)"),
          ExpressionAttributeNames: { "#version": "version" },
          ExpressionAttributeValues: { ":manifestVersion": 1,
            ":formArtifact": form.artifactId, ":formSha": form.sha256,
            ":candidate": candidateId, ":run": runId,
            ":subject": binding.subjectId, ":job": jobKey, ":lead": leadId,
            ":receipt": receiptArtifactId, ":owner": leaseToken,
            ":consent": binding.consentVersion, ":url": binding.postUrl,
            ":profile": form.profileArtifactId, ":profileSha": form.profileSha256,
            ":formFingerprint": form.formFingerprint,
            ":questions": form.approvedQuestions,
            ":entitlementRevision": binding.entitlementRevision,
            ":entitlementKey": exactEntitlement.sk,
            ":created": form.createdAtEpoch, ":now": claimNow,
            ...(material ? { ":materials": material } : {}) } } },
        { ConditionCheck: { TableName: this.table, Key: { pk, sk: pointerKey },
          ConditionExpression: material
            ? "attestationId=:attestation AND formFingerprint=:formFingerprint"
            : "attribute_not_exists(pk)",
          ...(material ? { ExpressionAttributeValues: {
            ":attestation": material.attestationId,
            ":formFingerprint": form.formFingerprint } } : {}) } },
        ...(material && provider ? [{ ConditionCheck: { TableName: this.table,
          Key: { pk, sk: provider.sk },
          ConditionExpression: "#state=:attested AND candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND leaseToken=:owner AND consentVersion=:consent AND postUrl=:url AND formFingerprint=:formFingerprint AND materialsSha256=:digest AND captureArtifactId=:capture AND capturedAtEpoch=:captured AND capturedAtEpoch<=:now AND expiresAtEpoch=:expiry AND expiresAtEpoch>:minProviderExpiry"
            + (provider.fileArtifactId ? " AND fileArtifactId=:file" : " AND attribute_not_exists(fileArtifactId)"),
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":attested": "attested", ":candidate": candidateId,
            ":run": runId, ":job": jobKey, ":lead": leadId,
            ":owner": leaseToken, ":consent": binding.consentVersion,
            ":url": binding.postUrl, ":formFingerprint": form.formFingerprint,
            ":digest": material.sha256, ":capture": provider.captureArtifactId,
            ":captured": material.capturedAtEpoch, ":expiry": material.expiresAtEpoch,
            ":now": claimNow,
            ":minProviderExpiry": claimNow + MIN_PROVIDER_REMAINING_SECONDS,
            ...(provider.fileArtifactId ? { ":file": provider.fileArtifactId } : {}) } } }] : []),
        { ConditionCheck: { TableName: this.entitlementTable,
          Key: { pk: exactEntitlement.pk, sk: exactEntitlement.sk },
          ConditionExpression: "attribute_exists(pk) AND #record = :approvedRecord",
          ExpressionAttributeNames: { "#record": "record" },
          ExpressionAttributeValues: { ":approvedRecord": exactEntitlement.record } } },
        { ConditionCheck: { TableName: this.entitlementTable,
          Key: { pk: exactEntitlement.pk, sk: entitlementStateKey },
          ConditionExpression: "revision=:revision",
          ExpressionAttributeValues: { ":revision": binding.entitlementRevision } } },
        { Put: { TableName: this.table,
          Item: { pk, sk: `EMPLOYER_SEND#${runId}`, candidateId, runId,
            state: "claimed", jobKey, leadId, postUrl: binding.postUrl,
            receiptArtifactId, leaseToken, claimedAtEpoch: claimNow },
          ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }
}

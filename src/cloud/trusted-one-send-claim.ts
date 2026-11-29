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
const reviewerArn = z.string().regex(
  /^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const bindingSchema = z.object({
  candidateId: uuid, runId: uuid, subjectId: z.string().min(1).max(128),
  leaseToken: uuid, receiptArtifactId: uuid,
  leadId: uuid, reviewedLeadFingerprint: digest,
  leadVerifiedAtEpoch: z.number().int().nonnegative(),
  consentVersion: z.number().int().positive(), taskDefinitionArn: taskArn,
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
    const now = Math.floor(this.clock() / 1000);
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
          ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:started AND realSubmission=:real AND taskDefinitionArn=:task",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
            ":started": "started", ":real": true, ":task": binding.taskDefinitionArn } } },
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
            receiptArtifactId, leaseToken, claimedAtEpoch: now },
          ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
      return true;
    } catch (error) {
      if (conditionalFailure(error)) return false;
      throw error;
    }
  }
}

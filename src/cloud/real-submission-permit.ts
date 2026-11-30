import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createHash } from "node:crypto";
import { z } from "zod";
import { officialSourceForLead } from "../browser/verify-official.js";
import { officialJobKey, type OfficialJobIdentity,
  type TrustedRealSubmissionReview } from "./durable-journal.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskDefinitionArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const reviewerArn = z.string().regex(
  /^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reviewedLead = z.object({
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), canonicalUrl: z.url(),
  sourceKey: z.string().regex(/^SOURCE#[a-f0-9]{64}$/),
  embeddedApplicationUrl: z.url().optional(),
  provenance: z.object({ kind: z.literal("official-ats-api"),
    provider: z.literal("greenhouse"), sourceUrl: z.url(),
    title: z.string().min(1).max(300), company: z.string().min(1).max(300),
    location: z.string().nullable(), descriptionText: z.string().min(1).max(100_000),
    sourcePublishedAt: z.string().nullable() }),
});

/** Excludes refresh time and expiry so an unchanged official refresh keeps its permit. */
export function officialLeadReviewFingerprint(value: unknown): string {
  const lead = reviewedLead.parse(value);
  return createHash("sha256").update(JSON.stringify([
    lead.jobKey, lead.canonicalUrl, lead.sourceKey, lead.embeddedApplicationUrl ?? null,
    lead.provenance.kind, lead.provenance.provider, lead.provenance.sourceUrl,
    lead.provenance.title, lead.provenance.company, lead.provenance.location,
    lead.provenance.descriptionText, lead.provenance.sourcePublishedAt,
  ])).digest("hex");
}
const permit = z.strictObject({
  pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid,
  state: z.literal("approved"), jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid, reviewedPostingUrl: z.url(),
  reviewedLeadFingerprint: digest,
  consentVersion: z.number().int().positive(),
  taskDefinitionArn, approvedBy: reviewerArn,
  approvedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(),
});

/** An operator must create a permit for one consented run and one immutable
 * reviewed task revision. No candidate-facing API creates these rows. */
export class DynamoRealSubmissionPermit {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, private readonly operatorIds: readonly string[]) {
    if (table !== "openapply-staging-run-ledger") throw new Error("Invalid permit ledger");
    if (operatorIds.length < 1 || operatorIds.length > 20
      || operatorIds.some(id => !reviewerArn.safeParse(id).success)) {
      throw new Error("Reviewed operator allowlist unavailable");
    }
  }

  /** Create once after an operator reviewed the exact posting and consent.
   * Transactional fences prevent issuance for a revoked, deleted, already
   * launched, or already submitted run even if preflight reads become stale. */
  async issue(input: { candidateId: string; runId: string; job: OfficialJobIdentity;
    leadId: string; reviewedPostingUrl: string; reviewedVerifiedAtEpoch: number;
    reviewedLeadFingerprint: string;
    consentVersion: number; reviewedTaskArn: string; approvedBy: string;
    nowEpoch: number; lifetimeSeconds: number }): Promise<void> {
    const candidate = uuid.parse(input.candidateId);
    const run = uuid.parse(input.runId);
    const reviewed = taskDefinitionArn.parse(input.reviewedTaskArn);
    const reviewer = reviewerArn.parse(input.approvedBy);
    const leadId = uuid.parse(input.leadId);
    const posting = officialSourceForLead(input.reviewedPostingUrl);
    if (!this.operatorIds.includes(reviewer)
      || input.job.provider.toLowerCase() !== "greenhouse"
      || posting?.source.provider !== "greenhouse"
      || posting.source.company.toLowerCase() !== input.job.employerId.toLowerCase()
      || posting.postingId.toLowerCase() !== input.job.requisitionId.toLowerCase()
      || !Number.isSafeInteger(input.consentVersion) || input.consentVersion < 1
      || !Number.isSafeInteger(input.reviewedVerifiedAtEpoch)
      || input.reviewedVerifiedAtEpoch < 0
      || !digest.safeParse(input.reviewedLeadFingerprint).success
      || !Number.isSafeInteger(input.nowEpoch) || input.nowEpoch < 0
      || !Number.isSafeInteger(input.lifetimeSeconds)
      || input.lifetimeSeconds < 60 || input.lifetimeSeconds > 900) {
      throw new Error("Real submission permit request unavailable");
    }
    const pk = `CANDIDATE#${candidate}`;
    const jobKey = officialJobKey(input.job);
    const sk = `REAL_SUBMISSION_PERMIT#${run}`;
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `RUN#${run}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND leadId=:lead AND consentVersion=:version AND jobKey=:job",
        ExpressionAttributeValues: { ":candidate": candidate, ":run": run,
          ":lead": leadId, ":version": input.consentVersion, ":job": jobKey } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `CONSENT#${run}` },
        ConditionExpression: "runId=:run AND version=:version AND #state=:granted",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":run": run, ":version": input.consentVersion,
          ":granted": "granted" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `DISPATCH#${run}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:queued",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": candidate, ":run": run,
          ":queued": "queued" } } },
      { ConditionCheck: { TableName: this.table,
        Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" },
        ConditionExpression: "#status=:open AND jobKey=:job AND canonicalUrl=:url AND attribute_not_exists(embeddedApplicationUrl) AND expiresAt>:now AND verifiedAtEpoch=:verified",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":open": "open", ":job": jobKey,
          ":url": input.reviewedPostingUrl, ":now": input.nowEpoch,
          ":verified": input.reviewedVerifiedAtEpoch } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `TASK#${run}` },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: jobKey },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName: this.table,
        Item: { pk, sk, candidateId: candidate, runId: run, state: "approved",
          jobKey, leadId, reviewedPostingUrl: input.reviewedPostingUrl,
          reviewedLeadFingerprint: input.reviewedLeadFingerprint,
          consentVersion: input.consentVersion, taskDefinitionArn: reviewed,
          approvedBy: reviewer, approvedAtEpoch: input.nowEpoch,
          expiresAtEpoch: input.nowEpoch + input.lifetimeSeconds },
        ConditionExpression: "attribute_not_exists(pk) OR expiresAtEpoch<=:now",
        ExpressionAttributeValues: { ":now": input.nowEpoch } } },
    ] }));
  }

  async allows(candidateId: string, runId: string, job: OfficialJobIdentity,
    consentVersion: number, reviewedTaskArn: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<boolean> {
    return (await this.readApproved(candidateId, runId, job, consentVersion,
      reviewedTaskArn, nowEpoch)) !== null;
  }

  /** A trusted broker uses this snapshot as the transaction's expected values.
   * A separate browser-supplied binding can never choose the review values. */
  async readApproved(candidateId: string, runId: string, job: OfficialJobIdentity,
    consentVersion: number, reviewedTaskArn: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<TrustedRealSubmissionReview | null> {
    const candidate = uuid.parse(candidateId);
    const run = uuid.parse(runId);
    taskDefinitionArn.parse(reviewedTaskArn);
    if (job.provider.toLowerCase() !== "greenhouse"
      || !Number.isSafeInteger(consentVersion) || consentVersion < 1
      || !Number.isSafeInteger(nowEpoch) || nowEpoch < 0) return null;
    const pk = `CANDIDATE#${candidate}`;
    const sk = `REAL_SUBMISSION_PERMIT#${run}`;
    const [result, deleted] = await Promise.all([
      this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk, sk }, ConsistentRead: true })),
      this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk, sk: "DELETED" }, ConsistentRead: true })),
    ]);
    if (deleted.Item || !result.Item) return null;
    const parsed = permit.safeParse(result.Item);
    if (!parsed.success) return null;
    const row = parsed.data;
    if (!(row.pk === pk && row.sk === sk
      && row.candidateId === candidate && row.runId === run
      && row.jobKey === officialJobKey(job)
      && row.consentVersion === consentVersion
      && row.taskDefinitionArn === reviewedTaskArn
      && this.operatorIds.includes(row.approvedBy)
      && row.approvedAtEpoch <= nowEpoch
      && row.expiresAtEpoch > nowEpoch
      && row.expiresAtEpoch - row.approvedAtEpoch <= 900)) return null;
    const lead = await this.reviewedLeadStillMatches(row.leadId, row.reviewedPostingUrl,
      row.reviewedLeadFingerprint, row.jobKey, nowEpoch);
    return lead ? { reviewedPostingUrl: row.reviewedPostingUrl,
      reviewedLeadFingerprint: row.reviewedLeadFingerprint,
      taskDefinitionArn: row.taskDefinitionArn, approvedBy: row.approvedBy,
      approvedAtEpoch: row.approvedAtEpoch, permitExpiresAtEpoch: row.expiresAtEpoch,
      sourceKey: lead.sourceKey, provenance: lead.provenance,
      verifiedAtEpoch: lead.verifiedAtEpoch } : null;
  }

  private async reviewedLeadStillMatches(leadId: string, reviewedPostingUrl: string,
    reviewedLeadFingerprint: string, jobKey: string, nowEpoch: number): Promise<{
      sourceKey: string; provenance: Record<string, unknown>;
      verifiedAtEpoch: number } | null> {
    const result = await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" }, ConsistentRead: true }));
    const lead = result.Item;
    let currentFingerprint: string;
    try { currentFingerprint = officialLeadReviewFingerprint(lead); }
    catch { return null; }
    if (!(lead?.status === "open" && lead.jobKey === jobKey
      && lead.embeddedApplicationUrl === undefined
      && lead.canonicalUrl === reviewedPostingUrl
      && currentFingerprint === reviewedLeadFingerprint
      && Number.isSafeInteger(lead.expiresAt) && lead.expiresAt > nowEpoch
      && Number.isSafeInteger(lead.verifiedAtEpoch))) return null;
    const parsed = reviewedLead.parse(lead);
    return { sourceKey: parsed.sourceKey, provenance: parsed.provenance,
      verifiedAtEpoch: lead.verifiedAtEpoch as number };
  }
}

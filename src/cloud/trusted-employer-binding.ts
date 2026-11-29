import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey } from "./durable-journal.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";
import { DynamoCandidatePlanStatus, type CanonicalEntitlementRow }
  from "../hosted/aws-plan-status.js";
import { requireHostedAccess } from "../hosted/entitlement.js";
import type { TrustedPostBinding } from "./trusted-employer-post.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const job = z.object({ provider: z.literal("greenhouse"), employerId: z.string().min(1),
  requisitionId: z.string().regex(/^\d{1,20}$/) });
const key = z.string().regex(/^JOB#[a-f0-9]{64}$/);
const arn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const taskInstanceArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);
const reviewer = z.string().regex(
  /^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const runRow = z.object({ pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid,
  subjectId: z.string().min(1).max(128), consentVersion: z.number().int().positive(),
  leadId: uuid, jobKey: key, job });
const taskRow = z.object({ pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid,
  state: z.literal("started"), realSubmission: z.literal(true), taskDefinitionArn: arn,
  taskArn: taskInstanceArn });
const consentRow = z.object({ pk: z.string(), sk: z.string(), runId: uuid,
  version: z.number().int().positive(), state: z.literal("granted") });
const leaseRow = z.object({ pk: z.string(), sk: z.literal("LEASE"),
  ownerToken: uuid, runId: uuid, expiresAt: z.number().int().positive() });
const permitRow = z.object({ pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid,
  state: z.literal("approved"), jobKey: key, leadId: uuid,
  reviewedPostingUrl: z.url(), reviewedLeadFingerprint: digest,
  consentVersion: z.number().int().positive(), taskDefinitionArn: arn,
  approvedBy: reviewer, approvedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive() });
const leadRow = z.object({ pk: z.string(), sk: z.literal("VERIFIED"),
  status: z.literal("open"), leadId: uuid, jobKey: key, canonicalUrl: z.url(),
  embeddedApplicationUrl: z.url().optional(), expiresAt: z.number().int().positive(),
  verifiedAtEpoch: z.number().int().nonnegative() });
/** Written only by a separately trusted form reviewer/owner, never the browser task. */
const actionRow = z.strictObject({ pk: z.string(), sk: z.string(),
  state: z.literal("reviewed"), candidateId: uuid, runId: uuid, ownerToken: uuid,
  jobKey: key, leadId: uuid, postUrl: z.url(), reviewedLeadFingerprint: digest,
  consentVersion: z.number().int().positive(), taskDefinitionArn: arn,
  approvedBy: reviewer, reviewedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive() });
const intentRow = z.object({ pk: z.string(), sk: z.string(),
  state: z.literal("submit_intent"), runId: uuid, ownerToken: uuid,
  consentVersion: z.number().int().positive(), receiptArtifactId: uuid,
  receiptSha256: z.never().optional() });
const manifestRow = z.object({ pk: z.string(), sk: z.string(), version: z.literal(1),
  artifactId: uuid, sha256: digest, candidateId: uuid, runId: uuid,
  subjectId: z.string().min(1).max(128), jobKey: key, leadId: uuid,
  receiptArtifactId: uuid, leaseToken: uuid,
  consentVersion: z.number().int().positive(), postUrl: z.url() });

function exactClassicGreenhousePost(raw: string, employerId: string,
  requisitionId: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:"
      && ["boards.greenhouse.io", "job-boards.greenhouse.io"].includes(url.hostname)
      && !url.port && !url.username && !url.password && !url.search && !url.hash
      && url.pathname === `/${employerId}/jobs/${requisitionId}/apply`;
  } catch { return false; }
}

/** This staging-only reader has no writer for REVIEWED_FORM_ACTION rows yet.
 * Its result is a preflight snapshot: claimOneSend must recheck critical rows
 * transactionally before the single upstream request. */
export class DynamoTrustedEmployerBinding {
  constructor(private readonly db: DynamoDBDocumentClient,
    private readonly ledgerTable: string, private readonly entitlementTable: string,
    private readonly reviewedTaskArn: string, private readonly reviewerIds: readonly string[],
    private readonly now: () => number = Date.now) {
    if (ledgerTable !== "openapply-staging-run-ledger" || !entitlementTable.trim()
      || !arn.safeParse(reviewedTaskArn).success || reviewerIds.length < 1
      || reviewerIds.some(id => !reviewer.safeParse(id).success)) {
      throw new Error("Trusted capture binding is not configured");
    }
  }

  async loadAuthorizedBinding(candidateIdInput: string, runIdInput: string,
    leaseTokenInput: string, callerTaskArnInput: string): Promise<TrustedPostBinding | null> {
    const candidateId = uuid.parse(candidateIdInput);
    const runId = uuid.parse(runIdInput);
    const leaseToken = uuid.parse(leaseTokenInput);
    const callerTaskArn = taskInstanceArn.parse(callerTaskArnInput);
    const pk = `CANDIDATE#${candidateId}`;
    const read = async (rowPk: string, sk: string) => (await this.db.send(new GetCommand({
      TableName: this.ledgerTable, Key: { pk: rowPk, sk }, ConsistentRead: true,
    }))).Item;
    if (await read(pk, "DELETED")) return null;
    const run = runRow.safeParse(await read(pk, `RUN#${runId}`));
    if (!run.success || run.data.pk !== pk || run.data.sk !== `RUN#${runId}`
      || run.data.candidateId !== candidateId || run.data.runId !== runId
      || run.data.jobKey !== officialJobKey(run.data.job)) return null;
    const identity = run.data;
    const nowMs = this.now();
    const nowEpoch = Math.floor(nowMs / 1000);
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 0) return null;
    const jobKey = identity.jobKey;
    const [taskRaw, consentRaw, leaseRaw, permitRaw, leadRaw, actionRaw, intentRaw,
      manifestRaw] = await Promise.all([
      read(pk, `TASK#${runId}`), read(pk, `CONSENT#${runId}`), read(pk, "LEASE"),
      read(pk, `REAL_SUBMISSION_PERMIT#${runId}`),
      read(`LEAD#${identity.leadId}`, "VERIFIED"),
      read(pk, `REVIEWED_FORM_ACTION#${runId}`), read(pk, jobKey),
      read(pk, `APPROVED_FORM_MANIFEST#${runId}`),
    ]);
    const task = taskRow.safeParse(taskRaw);
    const consent = consentRow.safeParse(consentRaw);
    const lease = leaseRow.safeParse(leaseRaw);
    const permit = permitRow.safeParse(permitRaw);
    const lead = leadRow.safeParse(leadRaw);
    const action = actionRow.safeParse(actionRaw);
    const intent = intentRow.safeParse(intentRaw);
    const manifest = manifestRow.safeParse(manifestRaw);
    if (!task.success || !consent.success || !lease.success || !permit.success
      || !lead.success || !action.success || !intent.success || !manifest.success) return null;
    if (task.data.pk !== pk || task.data.sk !== `TASK#${runId}`
      || task.data.candidateId !== candidateId || task.data.runId !== runId
      || task.data.taskDefinitionArn !== this.reviewedTaskArn
      || task.data.taskArn !== callerTaskArn
      || consent.data.pk !== pk || consent.data.sk !== `CONSENT#${runId}`
      || consent.data.runId !== runId || consent.data.version !== identity.consentVersion
      || lease.data.pk !== pk || lease.data.ownerToken !== leaseToken
      || lease.data.runId !== runId || lease.data.expiresAt <= nowEpoch
      || permit.data.pk !== pk || permit.data.sk !== `REAL_SUBMISSION_PERMIT#${runId}`
      || permit.data.candidateId !== candidateId || permit.data.runId !== runId
      || permit.data.jobKey !== jobKey || permit.data.leadId !== identity.leadId
      || permit.data.consentVersion !== identity.consentVersion
      || permit.data.taskDefinitionArn !== this.reviewedTaskArn
      || !this.reviewerIds.includes(permit.data.approvedBy)
      || permit.data.approvedAtEpoch > nowEpoch || permit.data.expiresAtEpoch <= nowEpoch
      || permit.data.expiresAtEpoch - permit.data.approvedAtEpoch > 900
      || lead.data.pk !== `LEAD#${identity.leadId}` || lead.data.leadId !== identity.leadId
      || lead.data.jobKey !== jobKey || lead.data.embeddedApplicationUrl !== undefined
      || lead.data.canonicalUrl !== permit.data.reviewedPostingUrl
      || lead.data.expiresAt <= nowEpoch
      || action.data.pk !== pk || action.data.sk !== `REVIEWED_FORM_ACTION#${runId}`
      || action.data.candidateId !== candidateId || action.data.runId !== runId
      || action.data.ownerToken !== leaseToken || action.data.jobKey !== jobKey
      || action.data.leadId !== identity.leadId
      || action.data.reviewedLeadFingerprint !== permit.data.reviewedLeadFingerprint
      || action.data.consentVersion !== identity.consentVersion
      || action.data.taskDefinitionArn !== this.reviewedTaskArn
      || !this.reviewerIds.includes(action.data.approvedBy)
      || action.data.reviewedAtEpoch < permit.data.approvedAtEpoch
      || action.data.reviewedAtEpoch > nowEpoch || action.data.expiresAtEpoch <= nowEpoch
      || action.data.expiresAtEpoch - action.data.reviewedAtEpoch > 900
      || !exactClassicGreenhousePost(action.data.postUrl, identity.job.employerId,
        identity.job.requisitionId)
      || intent.data.pk !== pk || intent.data.sk !== jobKey || intent.data.runId !== runId
      || intent.data.ownerToken !== leaseToken
      || intent.data.consentVersion !== identity.consentVersion
      || manifest.data.pk !== pk || manifest.data.sk !== `APPROVED_FORM_MANIFEST#${runId}`
      || manifest.data.candidateId !== candidateId || manifest.data.runId !== runId
      || manifest.data.subjectId !== identity.subjectId
      || manifest.data.jobKey !== jobKey || manifest.data.leadId !== identity.leadId
      || manifest.data.receiptArtifactId !== intent.data.receiptArtifactId
      || manifest.data.leaseToken !== leaseToken
      || manifest.data.consentVersion !== identity.consentVersion
      || manifest.data.postUrl !== action.data.postUrl) return null;
    let entitlement: CanonicalEntitlementRow | undefined;
    let entitlementRevision: string | undefined;
    try {
      if (officialLeadReviewFingerprint(leadRaw) !== permit.data.reviewedLeadFingerprint) return null;
      const snapshot = await new DynamoCandidatePlanStatus(this.db, this.entitlementTable)
        .loadStablePaidRows(identity.subjectId);
      if (!snapshot) return null;
      const rows = snapshot.rows.filter(row => row.record.kind !== "free-grant");
      const access = requireHostedAccess(identity.subjectId,
        rows.map(row => row.record), new Date(nowMs));
      const selected = rows.filter(row => row.sk ===
        `ENTITLEMENT#${access.kind}#${access.sourceId}`);
      if (selected.length !== 1) return null;
      entitlement = selected[0];
      entitlementRevision = snapshot.revision;
    } catch { return null; }
    if (!entitlement || !entitlementRevision) return null;
    // A deletion or row change after these reads is fenced by claimOneSend's
    // transaction. Do not turn this snapshot into a sender without that fence.
    return { candidateId, runId, subjectId: identity.subjectId,
      leaseToken, job: identity.job,
      leadId: identity.leadId, leadVerifiedAtEpoch: lead.data.verifiedAtEpoch,
      reviewedLeadFingerprint: permit.data.reviewedLeadFingerprint,
      consentVersion: identity.consentVersion, taskDefinitionArn: this.reviewedTaskArn,
      taskArn: callerTaskArn,
      permitApprovedBy: permit.data.approvedBy,
      permitReviewedPostingUrl: permit.data.reviewedPostingUrl,
      permitApprovedAtEpoch: permit.data.approvedAtEpoch,
      formActionApprovedBy: action.data.approvedBy,
      formActionReviewedAtEpoch: action.data.reviewedAtEpoch,
      postUrl: action.data.postUrl, receiptArtifactId: intent.data.receiptArtifactId,
      approvedFormArtifactId: manifest.data.artifactId,
      approvedFormSha256: manifest.data.sha256,
      entitlement, entitlementRevision };
  }
}

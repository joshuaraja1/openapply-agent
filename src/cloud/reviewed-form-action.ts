import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey } from "./durable-journal.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const arn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const reviewer = z.string().regex(/^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const job = z.object({ provider: z.literal("greenhouse"), employerId: z.string().min(1),
  requisitionId: z.string().regex(/^\d{1,20}$/) });
const runRow = z.object({ candidateId: uuid, runId: uuid, subjectId: z.string().min(1),
  leadId: uuid, consentVersion: z.number().int().positive(), jobKey: z.string(), job });
const permitRow = z.object({ candidateId: uuid, runId: uuid, state: z.literal("approved"),
  jobKey: z.string(), leadId: uuid, reviewedPostingUrl: z.url(),
  reviewedLeadFingerprint: digest, consentVersion: z.number().int().positive(),
  taskDefinitionArn: arn, approvedBy: reviewer, approvedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive() });
const leadRow = z.object({ status: z.literal("open"), leadId: uuid, jobKey: z.string(),
  canonicalUrl: z.url(), sourceKey: z.string(), embeddedApplicationUrl: z.never().optional(),
  verifiedAtEpoch: z.number().int().nonnegative(), expiresAt: z.number().int().positive(),
  provenance: z.record(z.string(), z.unknown()) });
const taskRow = z.object({ candidateId: uuid, runId: uuid, state: z.literal("started"),
  realSubmission: z.literal(true), taskDefinitionArn: arn });
const dispatchRow = z.object({ candidateId: uuid, runId: uuid,
  state: z.literal("launched") });
const consentRow = z.object({ runId: uuid, version: z.number().int().positive(),
  state: z.literal("granted") });
const leaseRow = z.object({ ownerToken: uuid, runId: uuid,
  expiresAt: z.number().int().positive() });
const intentRow = z.object({ runId: uuid, state: z.literal("submit_intent"),
  ownerToken: uuid, consentVersion: z.number().int().positive(),
  receiptArtifactId: uuid, receiptSha256: z.never().optional() });

export interface ReviewedFormActionInput {
  candidateId: string; runId: string; leaseToken: string; postUrl: string;
  reviewedTaskArn: string; approvedBy: string;
}

export function exactClassicGreenhousePost(raw: string, employerId: string,
  requisitionId: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:"
      && ["boards.greenhouse.io", "job-boards.greenhouse.io"].includes(url.hostname)
      && !url.port && !url.username && !url.password && !url.search && !url.hash
      && url.pathname === `/${employerId}/jobs/${requisitionId}/apply`;
  } catch { return false; }
}

/** Staging operator only. The browser task has no ledger write grant. A dry run
 * reads the same inputs but never creates an action row. */
export class DynamoReviewedFormAction {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, private readonly operatorIds: readonly string[],
    private readonly now: () => number = Date.now) {
    if (table !== "openapply-staging-run-ledger" || operatorIds.length < 1
      || operatorIds.some(id => !reviewer.safeParse(id).success)) {
      throw new Error("Reviewed form-action writer is unavailable");
    }
  }

  async review(input: ReviewedFormActionInput, commit = false): Promise<"dry-run" | "issued"> {
    const candidateId = uuid.parse(input.candidateId);
    const runId = uuid.parse(input.runId);
    const leaseToken = uuid.parse(input.leaseToken);
    const taskArn = arn.parse(input.reviewedTaskArn);
    const approvedBy = reviewer.parse(input.approvedBy);
    if (!this.operatorIds.includes(approvedBy)) throw new Error("Reviewer is unavailable");
    const pk = `CANDIDATE#${candidateId}`;
    const nowEpoch = Math.floor(this.now() / 1000);
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 0) throw new Error("Review time unavailable");
    const read = async (rowPk: string, sk: string) => (await this.db.send(new GetCommand({
      TableName: this.table, Key: { pk: rowPk, sk }, ConsistentRead: true,
    }))).Item;
    if (await read(pk, "DELETED")) throw new Error("Job seeker deletion is pending");
    const run = runRow.parse(await read(pk, `RUN#${runId}`));
    if (run.candidateId !== candidateId || run.runId !== runId
      || run.jobKey !== officialJobKey(run.job)
      || !exactClassicGreenhousePost(input.postUrl, run.job.employerId,
        run.job.requisitionId)) throw new Error("Reviewed exact-job action is unavailable");
    const [taskRaw, dispatchRaw, consentRaw, leaseRaw, permitRaw, leadRaw, intentRaw] = await Promise.all([
      read(pk, `TASK#${runId}`), read(pk, `DISPATCH#${runId}`),
      read(pk, `CONSENT#${runId}`), read(pk, "LEASE"),
      read(pk, `REAL_SUBMISSION_PERMIT#${runId}`), read(`LEAD#${run.leadId}`, "VERIFIED"),
      read(pk, run.jobKey),
    ]);
    const task = taskRow.parse(taskRaw);
    const dispatch = dispatchRow.parse(dispatchRaw);
    const consent = consentRow.parse(consentRaw);
    const lease = leaseRow.parse(leaseRaw);
    const permit = permitRow.parse(permitRaw);
    const lead = leadRow.parse(leadRaw);
    const intent = intentRow.parse(intentRaw);
    const fingerprint = officialLeadReviewFingerprint(leadRaw);
    if (task.candidateId !== candidateId || task.runId !== runId
      || task.taskDefinitionArn !== taskArn
      || dispatch.candidateId !== candidateId || dispatch.runId !== runId
      || consent.runId !== runId || consent.version !== run.consentVersion
      || lease.ownerToken !== leaseToken || lease.runId !== runId || lease.expiresAt <= nowEpoch
      || permit.candidateId !== candidateId || permit.runId !== runId
      || permit.jobKey !== run.jobKey || permit.leadId !== run.leadId
      || permit.consentVersion !== run.consentVersion || permit.taskDefinitionArn !== taskArn
      || !this.operatorIds.includes(permit.approvedBy)
      || permit.approvedAtEpoch > nowEpoch || permit.expiresAtEpoch <= nowEpoch
      || permit.expiresAtEpoch - permit.approvedAtEpoch > 900
      || nowEpoch < permit.approvedAtEpoch
      || permit.reviewedLeadFingerprint !== fingerprint
      || lead.leadId !== run.leadId || lead.jobKey !== run.jobKey
      || lead.canonicalUrl !== permit.reviewedPostingUrl || lead.expiresAt <= nowEpoch
      || intent.runId !== runId || intent.ownerToken !== leaseToken
      || intent.consentVersion !== run.consentVersion) {
      throw new Error("Reviewed run changed or is unavailable");
    }
    if (!commit) return "dry-run";
    const expiresAtEpoch = Math.min(nowEpoch + 300, permit.expiresAtEpoch, lease.expiresAt);
    if (expiresAtEpoch <= nowEpoch) throw new Error("Review window unavailable");
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `RUN#${runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND subjectId=:subject AND jobKey=:job AND job=:jobObject AND leadId=:lead AND consentVersion=:version",
        ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
          ":subject": run.subjectId, ":job": run.jobKey, ":jobObject": run.job,
          ":lead": run.leadId,
          ":version": run.consentVersion } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `TASK#${runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:started AND realSubmission=:real AND taskDefinitionArn=:task",
        ExpressionAttributeNames: { "#state": "state" }, ExpressionAttributeValues: {
          ":candidate": candidateId, ":run": runId, ":started": "started", ":real": true,
          ":task": taskArn } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `DISPATCH#${runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:launched",
        ExpressionAttributeNames: { "#state": "state" }, ExpressionAttributeValues: {
          ":candidate": candidateId, ":run": runId, ":launched": "launched" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `CONSENT#${runId}` },
        ConditionExpression: "runId=:run AND version=:version AND #state=:granted",
        ExpressionAttributeNames: { "#state": "state" }, ExpressionAttributeValues: {
          ":run": runId, ":version": run.consentVersion, ":granted": "granted" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "LEASE" },
        ConditionExpression: "ownerToken=:owner AND runId=:run AND expiresAt>:now",
        ExpressionAttributeValues: { ":owner": leaseToken, ":run": runId, ":now": nowEpoch } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `REAL_SUBMISSION_PERMIT#${runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:approved AND jobKey=:job AND leadId=:lead AND reviewedPostingUrl=:url AND reviewedLeadFingerprint=:fingerprint AND consentVersion=:version AND taskDefinitionArn=:task AND approvedBy=:reviewer AND approvedAtEpoch=:approvedAt AND expiresAtEpoch=:expiresAt AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" }, ExpressionAttributeValues: {
          ":candidate": candidateId, ":run": runId, ":approved": "approved",
          ":job": run.jobKey, ":lead": run.leadId, ":url": permit.reviewedPostingUrl,
          ":fingerprint": fingerprint, ":version": run.consentVersion, ":task": taskArn,
          ":reviewer": permit.approvedBy, ":approvedAt": permit.approvedAtEpoch,
          ":expiresAt": permit.expiresAtEpoch, ":now": nowEpoch } } },
      { ConditionCheck: { TableName: this.table, Key: { pk: `LEAD#${run.leadId}`, sk: "VERIFIED" },
        ConditionExpression: "#status=:open AND leadId=:lead AND jobKey=:job AND canonicalUrl=:url AND sourceKey=:source AND provenance=:provenance AND attribute_not_exists(embeddedApplicationUrl) AND verifiedAtEpoch=:verified AND expiresAt>:now",
        ExpressionAttributeNames: { "#status": "status" }, ExpressionAttributeValues: {
          ":open": "open", ":lead": run.leadId, ":job": run.jobKey,
          ":url": permit.reviewedPostingUrl, ":source": lead.sourceKey,
          ":provenance": lead.provenance, ":verified": lead.verifiedAtEpoch,
          ":now": nowEpoch } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: run.jobKey },
        ConditionExpression: "#state=:intent AND runId=:run AND ownerToken=:owner AND consentVersion=:version AND receiptArtifactId=:artifact AND attribute_not_exists(receiptSha256)",
        ExpressionAttributeNames: { "#state": "state" }, ExpressionAttributeValues: {
          ":intent": "submit_intent", ":run": runId, ":owner": leaseToken,
          ":version": run.consentVersion, ":artifact": intent.receiptArtifactId } } },
      { Put: { TableName: this.table, Item: { pk, sk: `REVIEWED_FORM_ACTION#${runId}`,
        state: "reviewed", candidateId, runId, ownerToken: leaseToken, jobKey: run.jobKey,
        leadId: run.leadId, postUrl: input.postUrl, reviewedLeadFingerprint: fingerprint,
        consentVersion: run.consentVersion, taskDefinitionArn: taskArn,
        approvedBy, reviewedAtEpoch: nowEpoch, expiresAtEpoch },
        ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
    return "issued";
  }
}

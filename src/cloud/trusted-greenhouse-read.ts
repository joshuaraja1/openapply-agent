import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey } from "./durable-journal.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";
import { DynamoCandidatePlanStatus } from "../hosted/aws-plan-status.js";
import { requireHostedAccess } from "../hosted/entitlement.js";
import type { TrustedReadResponse } from "./trusted-greenhouse-read-transport.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const taskInstanceArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);
const taskRoleArn = z.string().regex(
  /^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_\/-]+$/);
const reviewerArn = z.string().regex(
  /^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const job = z.object({ provider: z.literal("greenhouse"), employerId: z.string().min(1),
  requisitionId: z.string().regex(/^\d{1,20}$/) });
const runRow = z.object({ candidateId: uuid, runId: uuid, subjectId: z.string().min(1),
  consentVersion: z.number().int().positive(), leadId: uuid,
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), job });
const taskRow = z.object({ candidateId: uuid, runId: uuid, state: z.literal("started"),
  realSubmission: z.literal(true), taskDefinitionArn: taskArn, taskArn: taskInstanceArn });
const ownerTaskRow = z.object({ candidateId: uuid, runId: uuid,
  state: z.literal("started"), purpose: z.enum(["provider-read", "provider-material"]),
  leaseToken: uuid, jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid, consentVersion: z.number().int().positive(),
  taskDefinitionArn: taskArn, taskRoleArn, taskArn: taskInstanceArn,
  expiresAt: z.number().int().positive() });
const consentRow = z.object({ runId: uuid, version: z.number().int().positive(),
  state: z.literal("granted") });
const dispatchRow = z.object({ candidateId: uuid, runId: uuid,
  state: z.literal("launched") });
const leaseRow = z.object({ ownerToken: uuid, runId: uuid,
  expiresAt: z.number().int().positive() });
const permitRow = z.object({ candidateId: uuid, runId: uuid,
  state: z.literal("approved"), jobKey: z.string(), leadId: uuid,
  reviewedPostingUrl: z.url(), reviewedLeadFingerprint: digest,
  consentVersion: z.number().int().positive(), taskDefinitionArn: taskArn,
  approvedBy: reviewerArn, approvedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive() });
const leadRow = z.object({ leadId: uuid, jobKey: z.string(),
  status: z.literal("open"), canonicalUrl: z.url(),
  embeddedApplicationUrl: z.never().optional(),
  expiresAt: z.number().int().positive(), verifiedAtEpoch: z.number().int().nonnegative() });

export interface TrustedGreenhouseReadBinding {
  candidateId: string;
  runId: string;
  subjectId: string;
  leaseToken: string;
  taskDefinitionArn: string;
  taskArn: string;
  jobKey: string;
  leadId: string;
  postingUrl: string;
  reviewedLeadFingerprint: string;
  leadVerifiedAtEpoch: number;
  permitApprovedAtEpoch: number;
  consentVersion: number;
  entitlementSk: string;
  entitlementRevision: string;
}

function exactPostingUrl(raw: string, employerId: string,
  requisitionId: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:"
      && ["boards.greenhouse.io", "job-boards.greenhouse.io"].includes(url.hostname)
      && !url.port && !url.username && !url.password && !url.search && !url.hash
      && url.pathname === `/${employerId}/jobs/${requisitionId}`;
  } catch { return false; }
}

/** Read-only staging contract. A gateway service must separately authenticate
 * the calling ECS task; untrusted HTTP fields are never caller identity. */
export class DynamoTrustedGreenhouseReadBinding {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly ledgerTable: string, private readonly entitlementTable: string,
    private readonly reviewedOwnerTaskArn: string, private readonly reviewedOwnerRoleArn: string,
    private readonly reviewerIds: readonly string[],
    private readonly now: () => number = Date.now,
    private readonly materialOwner?: { taskDefinitionArn: string; taskRoleArn: string }) {
    if (ledgerTable !== "openapply-staging-run-ledger" || !entitlementTable.trim()
      || !taskArn.safeParse(reviewedOwnerTaskArn).success
      || !taskRoleArn.safeParse(reviewedOwnerRoleArn).success || reviewerIds.length < 1
      || reviewerIds.some(id => !reviewerArn.safeParse(id).success)
      || (materialOwner && (!taskArn.safeParse(materialOwner.taskDefinitionArn).success
        || !taskRoleArn.safeParse(materialOwner.taskRoleArn).success))) {
      throw new Error("Trusted read binding unavailable");
    }
  }

  async load(candidateIdInput: string, runIdInput: string,
    leaseTokenInput: string, callerTaskArnInput: string):
    Promise<TrustedGreenhouseReadBinding | null> {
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
    if (!run.success || run.data.candidateId !== candidateId || run.data.runId !== runId
      || run.data.jobKey !== officialJobKey(run.data.job)) return null;
    const identity = run.data;
    const nowMs = this.now();
    const nowEpoch = Math.floor(nowMs / 1000);
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 0) return null;
    const [taskRaw, ownerTaskRaw, consentRaw, dispatchRaw, leaseRaw, permitRaw, leadRaw, intentRaw]
      = await Promise.all([
        read(pk, `TASK#${runId}`), read(pk, `OWNER_TASK#${runId}`),
        read(pk, `CONSENT#${runId}`),
        read(pk, `DISPATCH#${runId}`), read(pk, "LEASE"),
        read(pk, `REAL_SUBMISSION_PERMIT#${runId}`),
        read(`LEAD#${identity.leadId}`, "VERIFIED"), read(pk, identity.jobKey),
      ]);
    const task = taskRow.safeParse(taskRaw);
    const ownerTask = ownerTaskRow.safeParse(ownerTaskRaw);
    const consent = consentRow.safeParse(consentRaw);
    const dispatch = dispatchRow.safeParse(dispatchRaw);
    const lease = leaseRow.safeParse(leaseRaw);
    const permit = permitRow.safeParse(permitRaw);
    const lead = leadRow.safeParse(leadRaw);
    const materialOwner = ownerTask.success && ownerTask.data.purpose === "provider-material";
    const intentAllowed = materialOwner
      ? intentRaw?.state === "submit_intent" && intentRaw.runId === runId
        && intentRaw.ownerToken === leaseToken
        && intentRaw.consentVersion === identity.consentVersion
        && uuid.safeParse(intentRaw.receiptArtifactId).success
        && intentRaw.receiptSha256 === undefined
        && intentRaw.exactJobConfirmed !== true
      : !intentRaw;
    if (!intentAllowed || !task.success || !ownerTask.success || !consent.success || !dispatch.success
      || !lease.success || !permit.success || !lead.success) return null;
    const p = permit.data;
    const l = lead.data;
    const expectedOwner = ownerTask.success && ownerTask.data.purpose === "provider-material"
      ? this.materialOwner : { taskDefinitionArn: this.reviewedOwnerTaskArn,
        taskRoleArn: this.reviewedOwnerRoleArn };
    if (!expectedOwner || task.data.candidateId !== candidateId || task.data.runId !== runId
      || ownerTask.data.candidateId !== candidateId
      || ownerTask.data.runId !== runId
      || ownerTask.data.taskDefinitionArn !== expectedOwner.taskDefinitionArn
      || ownerTask.data.taskRoleArn !== expectedOwner.taskRoleArn
      || ownerTask.data.taskArn !== callerTaskArn
      || ownerTask.data.expiresAt <= nowEpoch
      || ownerTask.data.leaseToken !== leaseToken
      || ownerTask.data.jobKey !== identity.jobKey
      || ownerTask.data.leadId !== identity.leadId
      || ownerTask.data.consentVersion !== identity.consentVersion
      || task.data.taskDefinitionArn === expectedOwner.taskDefinitionArn
      || task.data.taskArn === callerTaskArn
      || consent.data.runId !== runId || consent.data.version !== identity.consentVersion
      || dispatch.data.candidateId !== candidateId || dispatch.data.runId !== runId
      || lease.data.ownerToken !== leaseToken || lease.data.runId !== runId
      || lease.data.expiresAt <= nowEpoch
      || p.candidateId !== candidateId || p.runId !== runId
      || p.jobKey !== identity.jobKey || p.leadId !== identity.leadId
      || p.consentVersion !== identity.consentVersion
      || p.taskDefinitionArn !== task.data.taskDefinitionArn
      || !this.reviewerIds.includes(p.approvedBy)
      || p.approvedAtEpoch > nowEpoch || p.expiresAtEpoch <= nowEpoch
      || p.expiresAtEpoch - p.approvedAtEpoch > 900
      || l.leadId !== identity.leadId || l.jobKey !== identity.jobKey
      || l.expiresAt <= nowEpoch || l.canonicalUrl !== p.reviewedPostingUrl
      || !exactPostingUrl(l.canonicalUrl, identity.job.employerId,
        identity.job.requisitionId)) return null;
    try {
      if (officialLeadReviewFingerprint(leadRaw) !== p.reviewedLeadFingerprint) return null;
      const stable = await new DynamoCandidatePlanStatus(this.db as DynamoDBDocumentClient,
        this.entitlementTable).loadStablePaidRows(identity.subjectId);
      if (!stable) return null;
      const paid = stable.rows.filter(row => row.record.kind !== "free-grant");
      const access = requireHostedAccess(identity.subjectId,
        paid.map(row => row.record), new Date(nowMs));
      if (access.kind === "free-grant") return null;
      const selected = paid.filter(row => row.sk ===
        `ENTITLEMENT#${access.kind}#${access.sourceId}`);
      if (selected.length !== 1 || selected[0]?.pk !== `SUBJECT#${identity.subjectId}`) return null;
      return { candidateId, runId, subjectId: identity.subjectId, leaseToken,
        taskDefinitionArn: expectedOwner.taskDefinitionArn, taskArn: callerTaskArn,
        jobKey: identity.jobKey,
        leadId: identity.leadId, postingUrl: l.canonicalUrl,
        reviewedLeadFingerprint: p.reviewedLeadFingerprint,
        leadVerifiedAtEpoch: l.verifiedAtEpoch,
        permitApprovedAtEpoch: p.approvedAtEpoch,
        consentVersion: identity.consentVersion,
        entitlementSk: selected[0].sk, entitlementRevision: stable.revision };
    } catch { return null; }
  }
}

export interface AuthenticatedReviewedTask {
  /** Supplied by a separately trusted task-auth adapter, never request JSON. */
  candidateId: string;
  runId: string;
  taskDefinitionArn: string;
  taskArn: string;
}
export interface TrustedGreenhouseReadRequest {
  candidateId: string;
  runId: string;
  leaseToken: string;
  method: "GET" | "HEAD";
  resource?: "posting" | "embed";
}
export interface TrustedGreenhouseReadPorts {
  authenticateCaller(): Promise<AuthenticatedReviewedTask | null>;
  loadBinding(candidateId: string, runId: string,
    leaseToken: string, taskArn: string): Promise<TrustedGreenhouseReadBinding | null>;
  fetchOnce(url: string, init: RequestInit): Promise<TrustedReadResponse>;
}

/** The owner task chooses only a run and one of two exact read resources. The
 * trusted lead supplies the posting URL and its board/requisition derive the
 * classic Greenhouse form embed. No caller-selected URL reaches the network. */
export async function readTrustedGreenhousePosting(request: TrustedGreenhouseReadRequest,
  ports: TrustedGreenhouseReadPorts): Promise<{ status: 200; url: string;
    contentType: "text/html"; body: Uint8Array } | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const candidateId = uuid.parse(request.candidateId);
  const runId = uuid.parse(request.runId);
  const leaseToken = uuid.parse(request.leaseToken);
  const caller = await ports.authenticateCaller();
  if (!caller || caller.candidateId !== candidateId || caller.runId !== runId) return null;
  const binding = await ports.loadBinding(candidateId, runId, leaseToken, caller.taskArn);
  if (!binding || binding.candidateId !== candidateId || binding.runId !== runId
    || binding.leaseToken !== leaseToken
    || binding.taskDefinitionArn !== caller.taskDefinitionArn
    || binding.taskArn !== caller.taskArn) return null;
  if (!URL.canParse(binding.postingUrl)) return null;
  const path = new URL(binding.postingUrl).pathname.match(/^\/([A-Za-z0-9_-]+)\/jobs\/(\d{1,20})$/);
  if (!path || !exactPostingUrl(binding.postingUrl, path[1]!, path[2]!)) return null;
  if (request.resource !== undefined && request.resource !== "posting"
    && request.resource !== "embed") return null;
  const destination = request.resource === "embed"
    ? `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(path[1]!)}&token=${path[2]}`
    : binding.postingUrl;
  const response = await ports.fetchOnce(destination, { method: request.method,
    redirect: "manual", headers: { accept: "text/html" },
    signal: AbortSignal.timeout(15_000) });
  if (response.status !== 200 || response.url !== destination
    || response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
      !== "text/html") {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (reader) {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > 512 * 1024) return null;
        chunks.push(part.value);
      }
    }
  } finally { await reader?.cancel().catch(() => {}); }
  // A revoked lease, consent, permit, lead or paid row during a slow read
  // suppresses the response. Exact revalidation still does not authorize POST.
  const current = await ports.loadBinding(candidateId, runId, leaseToken, caller.taskArn);
  if (!current || JSON.stringify(current) !== JSON.stringify(binding)) return null;
  return { status: 200, url: destination, contentType: "text/html",
    body: request.method === "HEAD" ? new Uint8Array() : Buffer.concat(chunks, total) };
}

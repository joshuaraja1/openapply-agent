import { createHash } from "node:crypto";
import { z } from "zod";
import { officialJobKey, type OfficialJobIdentity } from "./durable-journal.js";
import type { HostedEntitlement } from "../hosted/entitlement.js";
import type { ApprovedEmployerFormManifest } from "./approved-employer-form.js";
import { canonicalApprovedEmployerPayload } from "./approved-employer-form-payload.js";

const MAX_FORM_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_COOKIE_BYTES = 8 * 1024;
const uuid = z.uuid();

export interface TrustedPostBinding {
  candidateId: string;
  runId: string;
  subjectId: string;
  leaseToken: string;
  job: OfficialJobIdentity;
  leadId: string;
  /** Atomic version fence for the official lead's last verified write. */
  leadVerifiedAtEpoch: number;
  reviewedLeadFingerprint: string;
  consentVersion: number;
  taskDefinitionArn: string;
  /** Exact ECS task instance authenticated by the private API. */
  taskArn: string;
  permitApprovedBy: string;
  permitReviewedPostingUrl: string;
  permitApprovedAtEpoch: number;
  formActionApprovedBy: string;
  formActionReviewedAtEpoch: number;
  /** Loaded from a reviewed provider adapter, never from the browser request. */
  postUrl: string;
  /** Reserved by the durable submit intent before this service is called. */
  receiptArtifactId: string;
  /** Exact encrypted manifest observed by the trusted binding reader. The
   * one-send transaction must fence these values before any employer POST. */
  approvedFormArtifactId: string;
  approvedFormSha256: string;
  /** Canonical row observed by the trusted reader; the one-send transaction
   * must condition-check its complete record in the entitlement table. */
  entitlement: { pk: string; sk: string; record: HostedEntitlement };
  /** Reconciler revision read on both sides of the entitlement query. */
  entitlementRevision: string;
}

export interface InterceptedEmployerPost {
  candidateId: string;
  runId: string;
  /** Current run lease. The capture service checks it against trusted storage. */
  leaseToken: string;
  url: string;
  contentType: string;
  cookie?: string;
  body: Uint8Array;
}

export interface EmployerPostResponse {
  status: number;
  url: string;
  body: Uint8Array;
  /** Bounded first-party HTTP media type for exact-job receipt validation. */
  contentType?: string;
}

export interface TrustedEmployerPostPorts {
  /** Must check current consent, entitlement, lease, permit, intent, and exact job. */
  loadAuthorizedBinding(candidateId: string, runId: string,
    leaseToken: string, callerTaskArn: string): Promise<TrustedPostBinding | null>;
  /** Load exact reviewed fields and approved answers from trusted storage. */
  loadApprovedFormManifest(binding: TrustedPostBinding): Promise<ApprovedEmployerFormManifest | null>;
  /** Atomic, durable, create-only claim. Never clear it after an ambiguous send. */
  claimOneSend(binding: TrustedPostBinding): Promise<boolean>;
  /** Performs one TLS POST with redirects disabled. No automatic retries. */
  sendOnce(url: string, body: Uint8Array, contentType: string,
    cookie?: string): Promise<EmployerPostResponse>;
  /** A separately reviewed parser of the actual employer response bytes. */
  parseExactConfirmation(response: EmployerPostResponse,
    job: OfficialJobIdentity): Promise<{ job: OfficialJobIdentity; confirmation: string } | null>;
  /** Encrypt and create the exact reserved S3 receipt object. */
  writeReceiptCreateOnly(binding: TrustedPostBinding, plaintext: Uint8Array): Promise<void>;
  /** Create-only attestation from the same plaintext bytes, never browser data. */
  attestCreateOnly(binding: TrustedPostBinding, receiptSha256: string,
    responseStatus: number): Promise<void>;
  /** Independent verifier invocation; failure is reconciled without another POST. */
  triggerVerifier(candidateId: string, runId: string): Promise<void>;
}

export type EmployerPostOutcome = "captured" | "needs_reconciliation";

function trustedGreenhouseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:" || !["boards.greenhouse.io", "job-boards.greenhouse.io"]
    .includes(url.hostname.toLowerCase()) || url.username || url.password || url.port || url.hash) {
    throw new Error("Trusted Greenhouse POST destination is unavailable");
  }
  return url.href;
}

/** This slice is not wired to a browser task or AWS role. The capture service,
 * not the browser, owns the one upstream POST and encrypted receipt bytes. */
export async function captureTrustedGreenhousePost(request: InterceptedEmployerPost,
  ports: TrustedEmployerPostPorts, callerTaskArn: string): Promise<EmployerPostOutcome> {
  const candidateId = uuid.parse(request.candidateId).toLowerCase();
  const runId = uuid.parse(request.runId).toLowerCase();
  const leaseToken = uuid.parse(request.leaseToken).toLowerCase();
  if (!/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/.test(
    callerTaskArn)) throw new Error("Authenticated employer task is unavailable");
  if (request.body.byteLength < 1 || request.body.byteLength > MAX_FORM_BYTES
    || request.contentType.length > 160
    || !/^(?:multipart\/form-data; boundary=[a-zA-Z0-9'()+_,.\/:=?-]{1,70}|application\/x-www-form-urlencoded)$/i
      .test(request.contentType)
    || (request.cookie && (Buffer.byteLength(request.cookie) > MAX_COOKIE_BYTES
      || /[\r\n\0]/.test(request.cookie)))) {
    throw new Error("Employer POST payload is unavailable");
  }
  // The intercepted request is browser-owned and mutable. Capture its bytes
  // and headers before the first await; compare and send this same snapshot.
  const formBytes = Buffer.from(request.body);
  const intercepted: InterceptedEmployerPost = { candidateId, runId, leaseToken,
    url: request.url, contentType: request.contentType,
    ...(request.cookie === undefined ? {} : { cookie: request.cookie }),
    body: formBytes };
  try {
    const binding = await ports.loadAuthorizedBinding(candidateId, runId, leaseToken,
      callerTaskArn);
    if (!binding || binding.candidateId !== candidateId || binding.runId !== runId
      || binding.leaseToken !== leaseToken
      || binding.taskArn !== callerTaskArn
      || binding.job.provider.toLowerCase() !== "greenhouse"
      || !uuid.safeParse(binding.receiptArtifactId).success
      || trustedGreenhouseUrl(binding.postUrl) !== trustedGreenhouseUrl(intercepted.url)) {
      throw new Error("Employer POST is not bound to an authorized run");
    }
    const manifest = await ports.loadApprovedFormManifest(binding);
    const approved = manifest
      ? await canonicalApprovedEmployerPayload(intercepted, binding, manifest) : null;
    if (!approved) {
      throw new Error("Employer POST does not match approved form data");
    }
    try {
      if (!await ports.claimOneSend(binding)) return "needs_reconciliation";

      // A claim is never released. Every error or timeout after this point is
      // ambiguous and requires reconciliation rather than a second employer POST.
      const response = await ports.sendOnce(binding.postUrl, approved.body,
        approved.contentType, intercepted.cookie);
      try {
        if (!Number.isInteger(response.status) || response.status < 200 || response.status >= 300
          || response.url !== binding.postUrl || response.body.byteLength > MAX_RESPONSE_BYTES) {
          return "needs_reconciliation";
        }
        const confirmation = await ports.parseExactConfirmation(response, binding.job);
        if (!confirmation || officialJobKey(confirmation.job) !== officialJobKey(binding.job)
          || !confirmation.confirmation.trim() || confirmation.confirmation.length > 2_000) {
          return "needs_reconciliation";
        }
        const plaintext = Buffer.from(JSON.stringify({ version: 1, job: binding.job,
          url: binding.postUrl, confirmation: confirmation.confirmation.trim() }));
        try {
          const sha256 = createHash("sha256").update(plaintext).digest("hex");
          await ports.writeReceiptCreateOnly(binding, plaintext);
          await ports.attestCreateOnly(binding, sha256, response.status);
          await ports.triggerVerifier(candidateId, runId);
          return "captured";
        } finally {
          plaintext.fill(0);
        }
      } finally {
        response.body.fill(0);
      }
    } catch {
      return "needs_reconciliation";
    } finally {
      approved.body.fill(0);
    }
  } finally {
    formBytes.fill(0);
  }
}

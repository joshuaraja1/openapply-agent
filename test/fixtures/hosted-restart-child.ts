/** A separate Node process standing in for one disposable Fargate task.
 * The JSON file is a deliberately small fake of shared DynamoDB/S3 ports.
 * It contains only fictional fixture data and is never used in production. */
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { handleQueuedApplication, type CloudRunPorts } from "../../src/cloud/queued-run.js";
import { HostedSubmissionBlocked } from "../../src/cloud/hosted-submission-blocked.js";
import { encodeCloudRunEnvelope } from "../../src/cloud/run-envelope.js";
import { officialJobKey, type OfficialJobIdentity } from "../../src/cloud/durable-journal.js";
import { candidateIdForSubject } from "../../src/cloud/hosted-run-creator.js";
import { handleReviewedRetryHttp } from "../../src/hosted/reviewed-retry-http.js";
import type { HostedHandoffState } from "../../src/cloud/hosted-handoff-state.js";

const file = process.argv[2]!;
const action = process.argv[3]!;
const issuer = "https://cognito.example.com/fictional-pool";
const origin = "https://app.example.com";
const oldRunId = "00000000-0000-4000-8000-000000000001";
const newRunId = "00000000-0000-4000-8000-000000000002";
const bRunId = "00000000-0000-4000-8000-000000000003";
const oldProfile = "00000000-0000-4000-8000-000000000004";
const approvedProfile = "00000000-0000-4000-8000-000000000005";
const leadId = "00000000-0000-4000-8000-000000000006";
const jobA: OfficialJobIdentity = { provider: "greenhouse", employerId: "fictional",
  requisitionId: "101" };
const jobB: OfficialJobIdentity = { provider: "greenhouse", employerId: "fictional",
  requisitionId: "202" };
type Run = { candidateId: string; subjectId: string; runId: string;
  profileArtifactId: string; job: OfficialJobIdentity;
  dispatch: "launched" | "needs_human" | "completed";
  consent: boolean; lease: string | null; formerLease?: string; activeTask: boolean;
  reviewedRetryRunId?: string };
type Journal = { status: "needs_reconciliation" | "confirmed"; runId: string;
  receiptArtifactId: string };
type State = { runs: Record<string, Run>; journal: Record<string, Journal>;
  handoffs: Record<string, { state: HostedHandoffState; artifactId: string;
    sha256: string }>; clicks: Record<string, number>; events: string[] };

const aSubject = "fictional-seeker-a";
const bSubject = "fictional-seeker-b";
const aCandidate = candidateIdForSubject(issuer, aSubject);
const bCandidate = candidateIdForSubject(issuer, bSubject);
const runKey = (candidateId: string, runId: string) => `${candidateId}/${runId}`;
const jobKey = (candidateId: string, job: OfficialJobIdentity) =>
  `${candidateId}/${officialJobKey(job)}`;
let state: State;
if (action === "init") {
  state = { runs: {}, journal: {}, handoffs: {}, clicks: {}, events: [] };
  state.runs[runKey(aCandidate, oldRunId)] = { candidateId: aCandidate,
    subjectId: aSubject, runId: oldRunId, profileArtifactId: oldProfile,
    job: jobA, dispatch: "launched", consent: true, lease: null, activeTask: true };
  state.runs[runKey(bCandidate, bRunId)] = { candidateId: bCandidate,
    subjectId: bSubject, runId: bRunId, profileArtifactId: oldProfile,
    job: jobB, dispatch: "launched", consent: true, lease: null, activeTask: true };
  await writeFile(file, JSON.stringify(state));
  process.stdout.write("initialized\n");
  process.exit(0);
}
state = JSON.parse(await readFile(file, "utf8")) as State;
async function persist() { await writeFile(file, JSON.stringify(state)); }
const selected = action === "complete-b" ? state.runs[runKey(bCandidate, bRunId)]
  : action === "resume-a" ? state.runs[runKey(aCandidate, newRunId)]
  : state.runs[runKey(aCandidate, oldRunId)];
if (!selected) throw new Error("Missing fake AWS run");
const run = selected;
const key = runKey(run.candidateId, run.runId);
const journalKey = jobKey(run.candidateId, run.job);
const paid = { kind: "free-grant", subjectId: run.subjectId, grantId: "fictional",
  approvedBy: "fictional-admin", startsAt: "2020-01-01T00:00:00Z",
  endsAt: "2099-01-01T00:00:00Z", revokedAt: null };

function ports(): CloudRunPorts {
  return {
    dispatch: { async readStatus() { return run.dispatch; } },
    billing: { async loadEntitlements() { return [paid]; } },
    authorization: { async ownsRun(candidateId, runId) {
      return candidateId === run.candidateId && runId === run.runId;
    }, async hasCurrentConsent() { return run.consent; } },
    journal: {
      async acquireLease() {
        if (run.lease) return null;
        run.lease = randomUUID(); await persist(); return run.lease;
      },
      async renewLease(_candidate, token) { return run.lease === token; },
      async releaseLease(_candidate, token) {
        if (run.lease === token) { run.formerLease = token; run.lease = null; await persist(); }
      },
      async readSubmission() { return state.journal[journalKey] ?? { status: "not_started" }; },
      async beginSubmission(_candidate, token) {
        if (run.lease !== token || !run.consent || state.journal[journalKey]
          || run.dispatch !== "launched") return null;
        const receiptArtifactId = randomUUID();
        state.journal[journalKey] = { status: "needs_reconciliation",
          runId: run.runId, receiptArtifactId };
        await persist(); return receiptArtifactId;
      },
      async markUncertain() { await persist(); },
      async confirmAfterVerification(_candidate, token, _job, receipt) {
        const row = state.journal[journalKey];
        if (run.lease !== token || !row || row.runId !== run.runId
          || row.receiptArtifactId !== receipt.artifactId) return false;
        row.status = "confirmed"; await persist(); return true;
      },
    },
    runRecords: { async loadIdentity() { return { subjectId: run.subjectId,
      consentVersion: 1, job: run.job }; },
      async loadProfileArtifactId() { return run.profileArtifactId; } },
    vault: { async restoreToPrivateTemp() { return { path: "/fictional/approved-profile",
      async cleanup() {} }; }, async put() { state.events.push(`receipt:${key}`); await persist(); } },
    application: { async prepare() {
      if (action === "pause-a") {
        const browserState = new TextEncoder().encode(JSON.stringify({ cookies: [], origins: [] }));
        throw new HostedSubmissionBlocked({ blockerCodes: ["unknown-required-field"],
          formUrl: "https://boards.greenhouse.io/fictional/jobs/101",
          browserState, resumeSha256: "a".repeat(64), job: run.job });
      }
      return { async submitOnce(beforeClick) {
        if (!await beforeClick()) return null;
        state.clicks[key] = (state.clicks[key] ?? 0) + 1;
        state.events.push(`click:${key}`); await persist();
        return { evidence: new TextEncoder().encode(`fictional exact receipt ${run.job.requisitionId}`),
          job: run.job };
      }, async close() {} };
    } },
    handoff: { async save(token, checkpoint) {
      if (run.lease !== token || checkpoint.runId !== run.runId) throw new Error("Stale handoff lease");
      const artifactId = randomUUID();
      const sha256 = createHash("sha256").update(JSON.stringify(checkpoint)).digest("hex");
      state.handoffs[key] = { state: checkpoint, artifactId, sha256 };
      run.dispatch = "needs_human"; run.activeTask = false;
      state.events.push(`handoff:${key}`); await persist();
    } },
    receiptVerifier: { async verify(receipt, expected) {
      return officialJobKey(receipt.job) === officialJobKey(expected)
        && new TextDecoder().decode(receipt.evidence) ===
          `fictional exact receipt ${expected.requisitionId}`;
    } },
    queue: { async acknowledge() { run.dispatch = "completed"; run.activeTask = false;
      await persist(); }, async acknowledgeHandoff() { await persist(); } },
  };
}

if (action === "stale-lease") {
  if (!run.formerLease) throw new Error("Missing fenced old lease");
  const result = await ports().journal.beginSubmission(run.candidateId,
    run.formerLease, run.runId, 1, run.job);
  if (result !== null) throw new Error("Stale task created a Submit intent");
  process.stdout.write("fenced\n");
} else if (action === "review-a") {
  if (run.dispatch !== "needs_human" || run.activeTask || run.lease) {
    throw new Error("Old fake AWS task did not stop before review");
  }
  const pointer = state.handoffs[key];
  if (!pointer) throw new Error("Missing durable handoff");
  const response = await handleReviewedRetryHttp(new Request(
    `${origin}/api/applications/reviewed-retry`, { method: "POST", headers: {
      origin, authorization: "Bearer a.b.c", "content-type": "application/json",
    }, body: JSON.stringify({ blockedRunId: oldRunId, newRunId,
      reviewedProfileArtifactId: approvedProfile,
      acknowledgement: "I reviewed and updated my application facts" }) }), {
    appOrigin: origin, issuer, verifySubject: async () => aSubject,
    ports: {
      loadBlockedRun: async () => ({ subjectId: aSubject, leadId,
        profileArtifactId: oldProfile, job: jobA }),
      readNeedsHumanPointer: async () => ({ artifactId: pointer.artifactId,
        sha256: pointer.sha256 }),
      readSubmission: async () => state.journal[jobKey(aCandidate, jobA)] ?? { status: "not_started" },
      hasCurrentConsent: async () => run.consent,
      hasActiveTask: async () => Object.values(state.runs).some(item =>
        item.candidateId === aCandidate && item.activeTask),
      verifyLiveLead: async () => ({ leadId, job: jobA, jobKey: officialJobKey(jobA),
        canonicalUrl: "https://boards.greenhouse.io/fictional/jobs/101",
        expiresAt: Math.floor(Date.now() / 1000) + 900 }),
      billing: { loadEntitlements: async () => [paid] },
      loadProfile: async () => ({ candidateId: aCandidate, artifactId: approvedProfile,
        subjectId: aSubject, applicationProfileReady: true as const }),
      profileObjectExists: async () => true,
      createOrGet: async record => {
        if (run.dispatch !== "needs_human" || run.reviewedRetryRunId
          || state.journal[jobKey(aCandidate, jobA)]) throw new Error("Recovery fenced");
        run.reviewedRetryRunId = record.runId;
        state.runs[runKey(aCandidate, record.runId)] = { candidateId: aCandidate,
          subjectId: aSubject, runId: record.runId,
          profileArtifactId: approvedProfile, job: jobA,
          dispatch: "launched", consent: true, lease: null, activeTask: true };
        await persist(); return "created" as const;
      },
    },
  });
  if (response.status !== 201) throw new Error(`Review failed: ${response.status}`);
  process.stdout.write("reviewed\n");
} else {
  const body = encodeCloudRunEnvelope({ version: 1, candidateId: run.candidateId,
    runId: run.runId, kind: "apply", scheduledAt: new Date().toISOString() }).body;
  const outcome = await handleQueuedApplication({ body, receiptHandle: run.runId }, ports());
  process.stdout.write(`${outcome}\n`);
}

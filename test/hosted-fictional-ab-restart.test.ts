import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { handleQueuedApplication, type CloudRunPorts } from "../src/cloud/queued-run.js";
import { HostedSubmissionBlocked } from "../src/cloud/hosted-submission-blocked.js";
import { encodeCloudRunEnvelope } from "../src/cloud/run-envelope.js";
import { encodeHostedHandoff, decodeHostedHandoff, type HostedHandoffState }
  from "../src/cloud/hosted-handoff-state.js";
import { createReviewedApplicationRetry } from "../src/cloud/reviewed-application-retry.js";
import { candidateIdForSubject, type TrustedRunRecord } from "../src/cloud/hosted-run-creator.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";

const issuer = "https://identity.openapply.invalid/fictional";
const subjectId = "fictional-job-seeker";
const candidateId = candidateIdForSubject(issuer, subjectId);
const firstRunId = "00000000-0000-4000-8000-000000000101";
const secondRunId = "00000000-0000-4000-8000-000000000102";
const retryRunId = "00000000-0000-4000-8000-000000000103";
const oldProfileId = "00000000-0000-4000-8000-000000000104";
const reviewedProfileId = "00000000-0000-4000-8000-000000000105";
const secondProfileId = "00000000-0000-4000-8000-000000000106";
const leadId = "00000000-0000-4000-8000-000000000107";
const jobA = { provider: "greenhouse", employerId: "fictional", requisitionId: "a" };
const jobB = { provider: "greenhouse", employerId: "fictional", requisitionId: "b" };
const host = "jobs.fictional.invalid";
const paid = { kind: "free-grant", subjectId, grantId: "fictional-grant",
  approvedBy: "fictional-admin", startsAt: "2020-01-01T00:00:00Z",
  endsAt: "2099-01-01T00:00:00Z", revokedAt: null };

type Run = { job: typeof jobA; profileArtifactId: string; status: "launched" | "needs_human" | "completed";
  reviewedFromRunId?: string };

function message(runId: string) {
  return { body: encodeCloudRunEnvelope({ version: 1, candidateId, runId,
    kind: "apply", scheduledAt: "2026-11-29T12:00:00Z" }).body, receiptHandle: runId };
}

/** Shared state stands in for durable dispatch, journal and encrypted vault;
 * each set of task ports below is reconstructed, with no retained browser object. */
function durableFixture() {
  const runs = new Map<string, Run>([
    [firstRunId, { job: jobA, profileArtifactId: oldProfileId, status: "launched" }],
    [secondRunId, { job: jobB, profileArtifactId: secondProfileId, status: "launched" }],
  ]);
  const profiles = new Map([[oldProfileId, "unknown"], [secondProfileId, "approved"],
    [reviewedProfileId, "approved"]]);
  const submission = new Map<string, "not_started" | "needs_reconciliation" | "confirmed">();
  const handoffs = new Map<string, Uint8Array>();
  const events: string[] = [];
  let finalClicks = 0;
  let browserStarts = 0;

  function task(runId: string): CloudRunPorts {
    const row = () => {
      const run = runs.get(runId);
      if (!run) throw new Error("Run missing");
      return run;
    };
    return {
      dispatch: { async readStatus() { return row().status; } },
      billing: { async loadEntitlements() { return [paid]; } },
      authorization: { async ownsRun(candidate, id) { return candidate === candidateId && id === runId; },
        async hasCurrentConsent() { return true; } },
      journal: {
        async acquireLease() { return `lease:${runId}`; },
        async renewLease() { return true; }, async releaseLease() { events.push(`release:${runId}`); },
        async readSubmission(_candidate, job) { return { status: submission.get(officialJobKey(job)) ?? "not_started" }; },
        async beginSubmission(_candidate, _token, _id, _consent, job) {
          const key = officialJobKey(job);
          if (submission.get(key) && submission.get(key) !== "not_started") return null;
          submission.set(key, "needs_reconciliation"); events.push(`intent:${runId}`);
          return "00000000-0000-4000-8000-000000000108";
        },
        async markUncertain() { events.push(`uncertain:${runId}`); },
        async confirmAfterVerification(_candidate, _token, job) {
          submission.set(officialJobKey(job), "confirmed"); return true;
        },
      },
      runRecords: { async loadIdentity() { return { subjectId, consentVersion: 1, job: row().job }; },
        async loadProfileArtifactId() { return row().profileArtifactId; } },
      vault: { async restoreToPrivateTemp(_candidate, _id, _token, artifactId) {
        return { path: artifactId, async cleanup() {} };
      }, async put() {} },
      handoff: { async save(_token, state) {
        const bytes = encodeHostedHandoff(state);
        handoffs.set(runId, Uint8Array.from(bytes)); bytes.fill(0);
        row().status = "needs_human"; events.push(`park:${runId}`);
      } },
      application: { async prepare(profilePath, job) {
        browserStarts++;
        events.push(`snapshot:${runId}:${profilePath}`);
        if (profiles.get(profilePath) === "unknown") {
          throw new HostedSubmissionBlocked({ blockerCodes: ["unknown-required-field"],
            formUrl: `https://${host}/apply/${job.requisitionId}`,
            browserState: new TextEncoder().encode(JSON.stringify({ cookies: [], origins: [] })),
            resumeSha256: "a".repeat(64), job });
        }
        return { async submitOnce(beforeClick) {
          if (!await beforeClick()) return null;
          finalClicks++;
          events.push(`click:${runId}`);
          return { job, evidence: new TextEncoder().encode(`fictional receipt ${job.requisitionId}`) };
        }, async close() {} };
      } },
      receiptVerifier: { async verify(receipt, job) {
        return officialJobKey(receipt.job) === officialJobKey(job)
          && new TextDecoder().decode(receipt.evidence) === `fictional receipt ${job.requisitionId}`;
      } },
      queue: { async acknowledge() { row().status = "completed"; },
        async acknowledgeHandoff() {} },
    };
  }

  return { task, runs, handoffs, events,
    setSubmission(job: typeof jobA, status: "not_started" | "needs_reconciliation" | "confirmed") {
      submission.set(officialJobKey(job), status);
    },
    get finalClicks() { return finalClicks; }, get browserStarts() { return browserStarts; },
    async reviewedRetry() {
      const now = new Date();
      return createReviewedApplicationRetry(issuer, subjectId, {
        blockedRunId: firstRunId, newRunId: retryRunId,
        reviewedProfileArtifactId: reviewedProfileId,
        acknowledgement: "I reviewed and updated my application facts",
      }, {
        async loadBlockedRun() { return { subjectId, leadId, profileArtifactId: oldProfileId, job: jobA }; },
        async readNeedsHumanPointer() {
          const bytes = handoffs.get(firstRunId);
          return bytes ? { artifactId: firstRunId,
            sha256: createHash("sha256").update(bytes).digest("hex") } : undefined;
        },
        async readSubmission(_candidate, job) {
          return { status: submission.get(officialJobKey(job)) ?? "not_started" };
        },
        async hasCurrentConsent() { return true; },
        async hasActiveTask() { return false; },
        async verifyLiveLead() { return { leadId, job: jobA, jobKey: officialJobKey(jobA),
          canonicalUrl: `https://${host}/apply/a`, expiresAt: Math.floor(now.getTime() / 1000) + 900 }; },
        billing: { async loadEntitlements() { return [paid]; } },
        async loadProfile() { return { candidateId, artifactId: reviewedProfileId,
          subjectId, applicationProfileReady: true as const }; },
        async profileObjectExists() { return true; },
        async createOrGet(record: TrustedRunRecord, _lead, _epoch, reviewedFrom) {
          if (reviewedFrom.blockedRunId !== firstRunId || runs.has(record.runId)) throw new Error("Retry link conflict");
          runs.set(record.runId, { job: record.job as typeof jobA,
            profileArtifactId: record.profileArtifactId, status: "launched",
            reviewedFromRunId: firstRunId });
          events.push(`retry-created:${record.runId}`);
          return "created" as const;
        },
      }, now);
    },
  };
}

describe("fictional hosted A/B handoff across task-port reconstruction", () => {
  it("parks A, completes B, and retries A with reviewed facts without replaying browser edits", async () => {
    const store = durableFixture();
    expect(await handleQueuedApplication(message(firstRunId), store.task(firstRunId))).toBe("needs_human");
    expect(store.events).toContain(`park:${firstRunId}`);
    expect(store.events).not.toContain(`intent:${firstRunId}`);
    expect(await handleQueuedApplication(message(firstRunId), store.task(firstRunId))).toBe("needs_human");
    expect(store.browserStarts).toBe(1);
    const sealed = store.handoffs.get(firstRunId)!;
    const checkpoint = decodeHostedHandoff(sealed, { candidateId, runId: firstRunId,
      job: jobA, employerHost: host });
    expect(checkpoint.blockerCodes).toEqual(["unknown-required-field"]);
    expect(checkpoint.browserState).toEqual({ cookies: [], origins: [] });

    expect(await handleQueuedApplication(message(secondRunId), store.task(secondRunId))).toBe("confirmed");
    expect(store.finalClicks).toBe(1);
    expect((await store.reviewedRetry()).record).toMatchObject({ runId: retryRunId,
      profileArtifactId: reviewedProfileId, job: jobA });
    expect(store.runs.get(retryRunId)?.reviewedFromRunId).toBe(firstRunId);

    // Fresh task ports simulate rebuilding the worker's dependencies. They open
    // a new fictional form and read approved facts without replaying DOM edits.
    expect(await handleQueuedApplication(message(retryRunId), store.task(retryRunId))).toBe("confirmed");
    expect(store.events).toContain(`snapshot:${retryRunId}:${reviewedProfileId}`);
    expect(store.events).not.toContain(`snapshot:${retryRunId}:${oldProfileId}`);
    expect(store.finalClicks).toBe(2);
    expect(await handleQueuedApplication(message(retryRunId), store.task(retryRunId)))
      .toBe("needs_reconciliation"); // Completed dispatch refuses another browser attempt.
    expect(store.finalClicks).toBe(2);
    expect(store.browserStarts).toBe(3); // A blocked, B completed, A retried.
  });

  it("refuses a reviewed retry if the blocked job has a prior submit intent", async () => {
    const store = durableFixture();
    await handleQueuedApplication(message(firstRunId), store.task(firstRunId));
    store.setSubmission(jobA, "needs_reconciliation");
    await expect(store.reviewedRetry()).rejects.toThrow("Reviewed retry is unavailable");
    expect(store.runs.has(retryRunId)).toBe(false);
    expect(() => decodeHostedHandoff(store.handoffs.get(firstRunId)!, {
      candidateId, runId: firstRunId, job: jobB, employerHost: host })).toThrow();
  });
});

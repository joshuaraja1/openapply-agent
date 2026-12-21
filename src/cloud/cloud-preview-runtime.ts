import type { HostedHandoffState } from "./hosted-handoff-state.js";
import { readFile, stat } from "node:fs/promises";
import { requireHostedAccess } from "../hosted/entitlement.js";
import { decodeCloudRunEnvelope } from "./run-envelope.js";
import { officialJobKey, type OfficialJobIdentity } from "./durable-journal.js";
import { PreviewPausedError, type HostedPreviewInput, type HostedPreviewOutcome } from "./hosted-pre-submit-preview.js";
import type { OfficialLeadRow } from "./official-lead-sync.js";

const MAX_PROFILE_BYTES = 512_000;

export interface CloudPreviewPorts {
  dispatch: { read(): Promise<{ body: string; state: "queued" | "launched" }> };
  runRecords: { loadIdentity(candidateId: string, runId: string): Promise<{
    subjectId: string; job: OfficialJobIdentity;
  }> };
  authorization: {
    ownsRun(candidateId: string, runId: string): Promise<boolean>;
    hasCurrentConsent(candidateId: string, runId: string): Promise<boolean>;
  };
  billing: { loadEntitlements(subjectId: string): Promise<readonly unknown[]> };
  journal: {
    acquireLease(candidateId: string, runId: string): Promise<string | null>;
    renewLease(candidateId: string, leaseToken: string): Promise<boolean>;
    releaseLease(candidateId: string, leaseToken: string): Promise<void>;
    readSubmission(candidateId: string, job: OfficialJobIdentity): Promise<{ status: string }>;
  };
  preview: { isPaused?(leaseToken: string): Promise<boolean>; loadBinding(leaseToken: string): Promise<{
    profileArtifactId: string; lead: OfficialLeadRow;
  }>; recordOutcome(leaseToken: string, job: OfficialJobIdentity, outcome: {
    status: "ready-for-review" | "needs-human"; blockerCount: number;
    resumeSha256: string; uploaded: boolean;
  }): Promise<void> };
  loadHandoff?(leaseToken: string, job: OfficialJobIdentity,
    lead: OfficialLeadRow): Promise<HostedHandoffState | undefined>;
  saveHandoff?(leaseToken: string, state: HostedHandoffState): Promise<void>;
  vault: { restoreToPrivateTemp(candidateId: string, runId: string,
    leaseToken: string, artifactId: string): Promise<{ path: string; cleanup(): Promise<void> }> };
}

/** A separate cloud entry point: it does not call beginSubmission, submitOnce,
 * or markDispatchCompleted. A preview is never an application receipt. */
export async function runCloudPreSubmitPreview(scope: {
  candidateId: string; runId: string;
}, directories: { work: string; browser: string }, ports: CloudPreviewPorts,
  preview: (input: HostedPreviewInput, checkPaused: () => Promise<void>,
    saveHandoff?: (snapshot: Pick<HostedHandoffState, "formUrl" | "browserState" | "resumeSha256" | "formManifestHash">) =>
      Promise<void>) =>
    Promise<HostedPreviewOutcome>): Promise<HostedPreviewOutcome | { status: "paused" }> {
  const dispatch = await ports.dispatch.read();
  const envelope = decodeCloudRunEnvelope(dispatch.body);
  if (dispatch.state !== "launched" || envelope.kind !== "apply"
    || envelope.candidateId !== scope.candidateId || envelope.runId !== scope.runId) {
    throw new Error("Preview dispatch does not match the launched task");
  }
  if (!await ports.authorization.ownsRun(scope.candidateId, scope.runId)
    || !await ports.authorization.hasCurrentConsent(scope.candidateId, scope.runId)) {
    throw new Error("Preview run is not authorized");
  }
  const run = await ports.runRecords.loadIdentity(scope.candidateId, scope.runId);
  requireHostedAccess(run.subjectId, await ports.billing.loadEntitlements(run.subjectId));
  if ((await ports.journal.readSubmission(scope.candidateId, run.job)).status !== "not_started") {
    throw new Error("Preview cannot run after submission intent");
  }
  const lease = await ports.journal.acquireLease(scope.candidateId, scope.runId);
  if (!lease) throw new Error("Preview lease is busy");
  let leaseFailure: Error | undefined;
  let renewal = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renewal.then(async () => {
      if (!await ports.journal.renewLease(scope.candidateId, lease)) {
        throw new Error("Preview lease expired");
      }
    }).catch(error => {
      leaseFailure = error instanceof Error ? error : new Error("Preview lease renewal failed");
    });
  }, 30_000);
  timer.unref();
  const checkPaused = async () => {
    if (await ports.preview.isPaused?.(lease)) throw new PreviewPausedError();
  };
  try {
    await checkPaused();
    // The broker revalidates the official posting, profile marker, consent,
    // entitlement, lease, and absence of a submit intent on this call.
    const binding = await ports.preview.loadBinding(lease);
    if (officialJobKey(binding.lead.job) !== officialJobKey(run.job)) {
      throw new Error("Preview posting changed after authorization");
    }
    const checkpoint = await ports.loadHandoff?.(lease, run.job, binding.lead);
    if (checkpoint && ((await ports.journal.readSubmission(scope.candidateId, run.job)).status
      !== "not_started" || checkpoint.candidateId !== scope.candidateId
      || officialJobKey(checkpoint.job) !== officialJobKey(run.job))) {
      throw new Error("Preview checkpoint is no longer eligible");
    }
    const restored = await ports.vault.restoreToPrivateTemp(scope.candidateId,
      scope.runId, lease, binding.profileArtifactId);
    try {
      const file = await stat(restored.path);
      if (!file.isFile() || file.size < 1 || file.size > MAX_PROFILE_BYTES) {
        throw new Error("Approved profile artifact is unavailable");
      }
      const bytes = await readFile(restored.path);
      try {
        let handoffSaved = false;
        const saveHandoff = ports.saveHandoff ? async (
          snapshot: Pick<HostedHandoffState, "formUrl" | "browserState" | "resumeSha256" | "formManifestHash">,
        ) => {
          await renewal;
          if (leaseFailure) throw leaseFailure;
          await ports.saveHandoff!(lease, { version: 1, ...scope, job: run.job, ...snapshot,
            capturedAt: new Date().toISOString(), blockerCodes: ["form-needs-review"] });
          handoffSaved = true;
        } : undefined;
        const outcome = await preview({ candidateId: scope.candidateId, runJob: run.job,
          lead: binding.lead, profileBytes: bytes,
          privateWorkDirectory: directories.work,
          privateBrowserDirectory: directories.browser,
          ...(checkpoint ? { checkpoint } : {}) }, checkPaused, saveHandoff);
        if (officialJobKey(outcome.job) !== officialJobKey(run.job)) {
          throw new Error("Preview outcome belongs to another job");
        }
        if (handoffSaved) {
          if (outcome.status !== "needs-human") throw new Error("Saved handoff requires review");
          return outcome;
        }
        await checkPaused();
        await renewal;
        if (leaseFailure) throw leaseFailure;
        await ports.preview.recordOutcome(lease, run.job, {
          status: outcome.status, blockerCount: outcome.blockers.length,
          resumeSha256: outcome.resumeSha256, uploaded: outcome.uploaded,
        });
        return outcome;
      } finally { bytes.fill(0); }
    } finally { await restored.cleanup(); }
  } catch (error) {
    if (error instanceof PreviewPausedError) return { status: "paused" };
    throw error;
  } finally {
    clearInterval(timer);
    await renewal;
    await ports.journal.releaseLease(scope.candidateId, lease);
  }
}

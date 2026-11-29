import { createHash } from "node:crypto";
import { z } from "zod";
import type { CandidateVault } from "./candidate-vault.js";
import type { DurableApplicationJournal, OfficialJobIdentity } from "./durable-journal.js";
import { officialJobKey } from "./durable-journal.js";
import { GreenhouseReceiptVerifier } from "./greenhouse-receipt.js";

export interface IndependentEmployerConfirmation {
  /** Obtained by a trusted capture/reconciliation service, never from the
   * browser task's receipt JSON or task capability. */
  source: "first-party-greenhouse";
  statusCode: number;
  job: OfficialJobIdentity;
  receiptSha256: string;
  exactJobConfirmed: boolean;
}

export interface EmployerConfirmationPort {
  lookup(candidateId: string, runId: string, job: OfficialJobIdentity,
    receiptSha256: string): Promise<IndependentEmployerConfirmation | null>;
}

export interface TrustedReceiptPorts {
  admission: {
    loadIdentity(candidateId: string, runId: string): Promise<{
      consentVersion: number; job: OfficialJobIdentity;
    }>;
  };
  journal: Pick<DurableApplicationJournal, "readSubmission" | "acquireLease"
    | "confirmTrustedReceipt" | "releaseLease">;
  vault: Pick<CandidateVault, "readReceipt">;
  employer: EmployerConfirmationPort;
}

export type TrustedReceiptResult = "confirmed" | "needs_reconciliation";

/** A separate trusted identity runs this after the browser has reserved and
 * uploaded one receipt. It never asks the browser to click Submit again. A
 * browser-authored JSON receipt alone can never satisfy employer.lookup(). */
export async function verifyReservedGreenhouseReceipt(candidateId: string, runId: string,
  ports: TrustedReceiptPorts, activeLeaseToken?: string): Promise<TrustedReceiptResult> {
  const identity = await ports.admission.loadIdentity(candidateId, runId);
  const job = identity.job;
  if (job.provider.toLowerCase() !== "greenhouse") return "needs_reconciliation";
  const submission = await ports.journal.readSubmission(candidateId, job);
  if (submission.status === "confirmed") {
    return submission.runId === runId ? "confirmed" : "needs_reconciliation";
  }
  if (submission.status !== "needs_reconciliation" || submission.runId !== runId
    || !submission.receiptArtifactId) return "needs_reconciliation";

  let plaintext: Buffer;
  try {
    plaintext = await ports.vault.readReceipt(candidateId, runId, submission.receiptArtifactId);
  } catch {
    // A missing, malformed, or undecryptable object is never confirmation.
    return "needs_reconciliation";
  }
  try {
    const receiptSha256 = createHash("sha256").update(plaintext).digest("hex");
    const localEvidence = await new GreenhouseReceiptVerifier().verify(
      { job, evidence: plaintext }, job);
    if (!localEvidence) return "needs_reconciliation";
    const independent = await ports.employer.lookup(candidateId, runId, job, receiptSha256);
    if (!independent || independent.source !== "first-party-greenhouse"
      || !Number.isInteger(independent.statusCode)
      || independent.statusCode < 200 || independent.statusCode >= 300
      || !independent.exactJobConfirmed
      || independent.receiptSha256 !== receiptSha256
      || officialJobKey(independent.job) !== officialJobKey(job)) {
      return "needs_reconciliation";
    }

    // The synchronous sender runs while the browser task still owns its lease.
    // A second acquire would always fail. The trusted sender may pass that
    // active token; confirmTrustedReceipt condition-checks its exact owner,
    // run, expiry, consent, permit, and reserved receipt in one transaction.
    // Operator reconciliation after a crash still acquires its own lease.
    const token = activeLeaseToken
      ? z.uuid().parse(activeLeaseToken) : await ports.journal.acquireLease(candidateId, runId);
    if (!token) return "needs_reconciliation";
    try {
      return await ports.journal.confirmTrustedReceipt(candidateId, token, runId,
        identity.consentVersion, job,
        { artifactId: submission.receiptArtifactId, sha256: receiptSha256 })
        ? "confirmed" : "needs_reconciliation";
    } finally {
      if (!activeLeaseToken) await ports.journal.releaseLease(candidateId, token);
    }
  } finally {
    plaintext.fill(0);
  }
}

import { describe, expect, it, vi } from "vitest";
import { encodeCloudRunEnvelope } from "../src/cloud/run-envelope.js";
import { handleQueuedApplication, type CloudRunPorts, type VerifiedReceipt }
  from "../src/cloud/queued-run.js";

const candidateId = "ec5a592a-a5ea-409f-b21b-0064558c72bb";
const paid = { kind: "free-grant", subjectId: candidateId, grantId: "grant-test",
  approvedBy: "admin-test", startsAt: "2020-01-01T00:00:00Z",
  endsAt: "2099-01-01T00:00:00Z", revokedAt: null };
const runId = "e4590bf1-91c4-4a63-9203-a8715a68d8d4";
const job = { provider: "Greenhouse", employerId: "acme", requisitionId: "109" };
const evidence = new TextEncoder().encode("Employer confirmation for requisition 109");
const reservedReceiptId = "8c231a91-c73b-4e2d-b085-5d5ebf302311";

function message(id = runId): { body: string; receiptHandle: string } {
  return {
    body: encodeCloudRunEnvelope({ version: 1, candidateId, runId: id,
      kind: "apply", scheduledAt: "2026-11-26T20:00:00Z" }).body,
    receiptHandle: "opaque-sqs-receipt",
  };
}

function harness(targetJob = job) {
  const events: string[] = [];
  let status: "not_started" | "needs_reconciliation" | "confirmed" = "not_started";
  let busy = false;
  let leaseRenewalSucceeds = true;
  let intentWriteSucceeds = true;
  let confirmSucceeds = true;
  let storedArtifactId: string | undefined;
  let owned = true;
  let currentConsent = true;
  let entitlement: unknown[] = [paid];
  let billingReadFails = false;
  let billingReadFailAt = 0;
  let billingReadCount = 0;
  let revokePaymentDuringPrepare = false;
  let revokePaymentAtIntent = false;
  let revokeDuringPrepare = false;
  let consentGranted = true;
  let clickResult: VerifiedReceipt | null = { evidence, job: targetJob };
  let externalConfirmation: { runId: string; artifactId: string; sha256?: string } | null = null;
  let clickThrows = false;
  let failsBeforeClick = false;
  let prepareThrows = false;
  let ackThrows = false;
  let cleanupThrows = false;
  let browserCloseThrows = false;
  const ports: CloudRunPorts = {
    dispatch: { async readStatus() { return "launched"; } },
    billing: { async loadEntitlements() {
      events.push("billing");
      billingReadCount++;
      if (billingReadFails || billingReadCount === billingReadFailAt) {
        throw new Error("DynamoDB unavailable");
      }
      return entitlement;
    } },
    authorization: {
      async ownsRun() { events.push("owns-run"); return owned; },
      async hasCurrentConsent() { events.push("has-consent"); return currentConsent; },
    },
    journal: {
      async acquireLease() { events.push("lease"); return busy ? null : "lease-token"; },
      async renewLease() { events.push("renew"); return leaseRenewalSucceeds; },
      async releaseLease() { events.push("release"); },
      async readSubmission() {
        events.push("status");
        if (status === "confirmed" && externalConfirmation) return { status,
          runId: externalConfirmation.runId, receiptArtifactId: externalConfirmation.artifactId,
          ...(externalConfirmation.sha256 ? { receiptSha256: externalConfirmation.sha256 } : {}) };
        return status === "not_started" ? { status } : { status, receiptArtifactId: reservedReceiptId };
      },
      async beginSubmission() {
        events.push("intent");
        if (!intentWriteSucceeds || !consentGranted) return null;
        if (status !== "not_started") return null;
        status = "needs_reconciliation";
        if (revokePaymentAtIntent) entitlement = [];
        return reservedReceiptId;
      },
      async markUncertain() { events.push("uncertain"); },
      async confirmAfterVerification() {
        events.push("confirmed");
        if (!confirmSucceeds) return false;
        status = "confirmed";
        return true;
      },
    },
    runRecords: {
      async loadIdentity() { events.push("load-identity"); return { subjectId: candidateId,
        consentVersion: 1, job: targetJob }; },
      async loadProfileArtifactId() { events.push("load-profile-id"); return runId; },
    },
    vault: {
      async restoreToPrivateTemp() {
        events.push("restore");
        return { path: "/private/test-profile", async cleanup() {
          events.push("cleanup");
          if (cleanupThrows) throw new Error("private profile cleanup failed");
        } };
      },
      async put(_candidateId, _runId, _leaseToken, artifactId) {
        storedArtifactId = artifactId; events.push("receipt-stored"); },
    },
    application: {
      async prepare() {
        events.push("prepare");
        if (prepareThrows) throw new Error("preflight failed");
        if (revokeDuringPrepare) currentConsent = false;
        if (revokePaymentDuringPrepare) entitlement = [];
        return { async submitOnce(beforeClick) {
          if (failsBeforeClick) throw new Error("browser closed before click");
          if (!await beforeClick()) return null;
          events.push("click");
          if (clickThrows) throw new Error("browser lost after click");
          if (clickResult?.trustedCapture
            && externalConfirmation) status = "confirmed";
          return clickResult;
        }, async close() {
          events.push("browser-close");
          if (browserCloseThrows) throw new Error("browser cleanup failed");
        } };
      },
    },
    receiptVerifier: { async verify() { events.push("verify"); return true; } },
    queue: { async acknowledge() {
      events.push("ack");
      if (ackThrows) throw new Error("SQS delete failed");
    } },
  };
  return {
    ports, events,
    setBusy(value: boolean) { busy = value; },
    setLeaseRenewalSucceeds(value: boolean) { leaseRenewalSucceeds = value; },
    setIntentWriteSucceeds(value: boolean) { intentWriteSucceeds = value; },
    setConfirmSucceeds(value: boolean) { confirmSucceeds = value; },
    setOwned(value: boolean) { owned = value; },
    setCurrentConsent(value: boolean) { currentConsent = value; },
    setEntitlement(value: unknown[]) { entitlement = value; },
    setBillingReadFails(value: boolean) { billingReadFails = value; },
    setBillingReadFailAt(value: number) { billingReadFailAt = value; },
    setRevokePaymentDuringPrepare(value: boolean) { revokePaymentDuringPrepare = value; },
    setRevokePaymentAtIntent(value: boolean) { revokePaymentAtIntent = value; },
    setRevokeDuringPrepare(value: boolean) { revokeDuringPrepare = value; },
    setConsentGranted(value: boolean) { consentGranted = value; },
    setClickThrows(value: boolean) { clickThrows = value; },
    setFailsBeforeClick(value: boolean) { failsBeforeClick = value; },
    setPrepareThrows(value: boolean) { prepareThrows = value; },
    setClickResult(value: VerifiedReceipt | null) { clickResult = value; },
    setExternalConfirmation(value: { runId: string; artifactId: string; sha256?: string } | null) {
      externalConfirmation = value;
    },
    setAckThrows(value: boolean) { ackThrows = value; },
    setCleanupThrows(value: boolean) { cleanupThrows = value; },
    setBrowserCloseThrows(value: boolean) { browserCloseThrows = value; },
    getStatus() { return status; },
    getStoredArtifactId() { return storedArtifactId; },
  };
}

describe("cloud queued application bridge", () => {
  it("retries a pending provider material task without intent or click, then uses the trusted binding", async () => {
    const h = harness();
    const binding = { attestationId: "86c64c54-9b3a-42c2-b949-a4b12ea645dc",
      leadId: "42e00652-c455-4b15-927d-a7875df1e75b",
      formFingerprint: "a".repeat(64), materialsSha256: "b".repeat(64),
      postUrl: "https://boards.greenhouse.io/acme/jobs/109",
      expiresAtEpoch: 1_800_000_000 };
    let ready = false;
    h.ports.providerMaterials = { async ensureReady() {
      h.events.push("owner-material");
      return ready ? binding : null;
    } };
    h.ports.journal.beginSubmissionWithMaterials = async (_candidate, _token, _run,
      _version, _job, actual) => {
      expect(actual).toEqual(binding);
      h.events.push("bound-intent");
      return h.ports.journal.beginSubmission(candidateId, "lease-token", runId, 1, job);
    };
    expect(await handleQueuedApplication(message(), h.ports)).toBe("retry");
    expect(h.events).toContain("owner-material");
    expect(h.events).not.toContain("intent");
    expect(h.events).not.toContain("click");
    ready = true;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("confirmed");
    expect(h.events).toContain("bound-intent");
    expect(h.events).toContain("click");
  });
  it("renews the lease while a slow employer form is prepared", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      let entered!: () => void;
      let finish!: () => void;
      const preparing = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const original = h.ports.application.prepare;
      h.ports.application.prepare = async (...args) => {
        entered();
        await gate;
        return original(...args);
      };
      const run = handleQueuedApplication(message(), h.ports);
      await preparing;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(h.events.filter(event => event === "renew")).toHaveLength(3);
      finish();
      expect(await run).toBe("confirmed");
      expect(h.events.indexOf("intent")).toBeLessThan(h.events.indexOf("click"));
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("does not write submit intent when a timed renewal loses the lease", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      let entered!: () => void;
      let finish!: () => void;
      const preparing = new Promise<void>(resolve => { entered = resolve; });
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const original = h.ports.application.prepare;
      h.ports.application.prepare = async (...args) => {
        entered();
        await gate;
        return original(...args);
      };
      const run = handleQueuedApplication(message(), h.ports);
      await preparing;
      h.setLeaseRenewalSucceeds(false);
      await vi.advanceTimersByTimeAsync(30_000);
      finish();
      expect(await run).toBe("retry");
      expect(h.events).not.toContain("intent");
      expect(h.events).not.toContain("click");
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("does not confirm or acknowledge when the lease is lost during a final click", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      let clicked!: () => void;
      let finish!: () => void;
      const clicking = new Promise<void>(resolve => { clicked = resolve; });
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const original = h.ports.application.prepare;
      h.ports.application.prepare = async (...args) => {
        const prepared = await original(...args);
        return { ...prepared, async submitOnce(beforeClick) {
          clicked();
          await gate;
          return prepared.submitOnce(beforeClick);
        } };
      };
      const run = handleQueuedApplication(message(), h.ports);
      await clicking;
      h.setLeaseRenewalSucceeds(false);
      await vi.advanceTimersByTimeAsync(30_000);
      finish();
      expect(await run).toBe("needs_reconciliation");
      expect(h.events).toContain("uncertain");
      expect(h.events).not.toContain("confirmed");
      expect(h.events).not.toContain("ack");
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("does not click when ownership expires during the final access check", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      let checking!: () => void;
      let finish!: () => void;
      const accessCheck = new Promise<void>(resolve => { checking = resolve; });
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const original = h.ports.billing.loadEntitlements;
      let reads = 0;
      h.ports.billing.loadEntitlements = async (...args) => {
        if (++reads === 3) {
          checking();
          await gate;
        }
        return original(...args);
      };
      const run = handleQueuedApplication(message(), h.ports);
      await accessCheck;
      h.setLeaseRenewalSucceeds(false);
      await vi.advanceTimersByTimeAsync(30_000);
      finish();
      expect(await run).toBe("needs_reconciliation");
      expect(h.events).toContain("intent");
      expect(h.events).toContain("uncertain");
      expect(h.events).not.toContain("click");
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("rechecks paid access after adapter-side work and before its final click", async () => {
    const h = harness();
    let entered!: () => void;
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const original = h.ports.application.prepare;
    h.ports.application.prepare = async (...args) => {
      const prepared = await original(...args);
      return { ...prepared, async submitOnce(beforeClick) {
        entered();
        await gate;
        return prepared.submitOnce(beforeClick);
      } };
    };
    const run = handleQueuedApplication(message(), h.ports);
    await waiting;
    h.setEntitlement([]);
    finish();
    expect(await run).toBe("needs_reconciliation");
    expect(h.events).toContain("intent");
    expect(h.events).toContain("uncertain");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("confirmed");
  });

  it("rejects an adapter receipt that bypasses the final-click guard", async () => {
    const h = harness();
    h.ports.application.prepare = async () => ({ async submitOnce() {
      return { evidence, job };
    } });
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).toContain("uncertain");
    expect(h.events).not.toContain("confirmed");
  });

  it("requires current paid or granted access before restoring a profile", async () => {
    const h = harness();
    h.setEntitlement([]);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("payment_required");
    expect(h.events).not.toContain("restore");
    expect(h.events).not.toContain("intent");
    expect(h.events).not.toContain("ack");
  });

  it("retries billing outages and corrupt records rather than showing a paywall", async () => {
    const h = harness();
    h.setBillingReadFails(true);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("retry");
    expect(h.events).not.toContain("restore");
    h.setBillingReadFails(false);
    h.setEntitlement([{ invalid: true }]);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("retry");
    expect(h.events).not.toContain("click");
  });

  it("rechecks access after preparation and before durable submit intent", async () => {
    const h = harness();
    h.setRevokePaymentDuringPrepare(true);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("payment_required");
    expect(h.events.filter(event => event === "billing")).toHaveLength(2);
    expect(h.events).toContain("cleanup");
    expect(h.events).not.toContain("intent");
    expect(h.events).not.toContain("click");
  });

  it("does not click after paid access disappears during submit intent", async () => {
    const h = harness();
    h.setRevokePaymentAtIntent(true);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).toContain("intent");
    expect(h.events).toContain("uncertain");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("leaves an intent uncertain when the final billing read fails", async () => {
    const h = harness();
    h.setBillingReadFailAt(3);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).toContain("uncertain");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });
  it("persists intent before one click and confirms before acknowledging SQS", async () => {
    const h = harness();
    expect(await handleQueuedApplication(message(), h.ports)).toBe("confirmed");
    expect(h.events.indexOf("intent")).toBeLessThan(h.events.indexOf("click"));
    expect(h.events.indexOf("receipt-stored")).toBeLessThan(h.events.indexOf("confirmed"));
    expect(h.events.indexOf("confirmed")).toBeLessThan(h.events.indexOf("ack"));
    expect(h.events).toContain("cleanup");
    expect(h.getStatus()).toBe("confirmed");
  });

  it("accepts a trusted sender result only after exact-run independent confirmation", async () => {
    const h = harness();
    h.setClickResult({ trustedCapture: true, evidence: new Uint8Array(), job });
    h.setExternalConfirmation({ runId, artifactId: reservedReceiptId, sha256: "a".repeat(64) });
    expect(await handleQueuedApplication(message(), h.ports)).toBe("confirmed");
    expect(h.events.indexOf("intent")).toBeLessThan(h.events.indexOf("click"));
    expect(h.events.indexOf("click")).toBeLessThan(h.events.lastIndexOf("status"));
    expect(h.events).not.toContain("receipt-stored");
    expect(h.events).not.toContain("verify");
    expect(h.events).not.toContain("uncertain");
    expect(h.events).toContain("ack");
  });

  it.each([
    { name: "wrong run", confirmation: { runId: "eb755d23-44d4-4224-973a-2cde18143273",
      artifactId: reservedReceiptId, sha256: "a".repeat(64) } },
    { name: "wrong reserved receipt", confirmation: { runId,
      artifactId: "eb755d23-44d4-4224-973a-2cde18143273", sha256: "a".repeat(64) } },
    { name: "missing digest", confirmation: { runId, artifactId: reservedReceiptId } },
    { name: "malformed digest", confirmation: { runId, artifactId: reservedReceiptId,
      sha256: "not-a-digest" } },
  ])("leaves trusted sender $name for reconciliation without acknowledging", async ({ confirmation }) => {
    const h = harness();
    h.setClickResult({ trustedCapture: true, evidence: new Uint8Array(), job });
    h.setExternalConfirmation(confirmation);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("receipt-stored");
    expect(h.events).not.toContain("verify");
    expect(h.events).not.toContain("ack");
  });

  it("does not accept an unconfirmed trusted sender result", async () => {
    const h = harness();
    h.setClickResult({ trustedCapture: true, evidence: new Uint8Array(), job });
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("ack");
    expect(h.events).not.toContain("receipt-stored");
  });

  it("rejects browser-supplied receipt bytes in the trusted sender path", async () => {
    const h = harness();
    h.setClickResult({ trustedCapture: true, evidence, job });
    h.setExternalConfirmation({ runId, artifactId: reservedReceiptId, sha256: "a".repeat(64) });
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("ack");
    expect(h.events).not.toContain("receipt-stored");
  });

  it("rejects a trusted sender marker for another requisition", async () => {
    const h = harness();
    h.setClickResult({ trustedCapture: true, evidence: new Uint8Array(),
      job: { ...job, requisitionId: "654321" } });
    h.setExternalConfirmation({ runId, artifactId: reservedReceiptId, sha256: "a".repeat(64) });
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("ack");
  });

  it("acknowledges a duplicate delivery without preparing or clicking again", async () => {
    const h = harness();
    await handleQueuedApplication(message(), h.ports);
    h.events.length = 0;
    expect(await handleQueuedApplication(message("eb755d23-44d4-4224-973a-2cde18143273"), h.ports))
      .toBe("already_confirmed");
    expect(h.events).toContain("ack");
    expect(h.events).not.toContain("restore");
    expect(h.events).not.toContain("click");
  });

  it("does not load candidate state or ack while another worker holds the lease", async () => {
    const h = harness();
    h.setBusy(true);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("lease_busy");
    expect(h.events).toEqual(["owns-run", "lease"]);
  });

  it("never writes intent or clicks when the candidate lease was lost during preparation", async () => {
    const h = harness();
    h.setLeaseRenewalSucceeds(false);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("retry");
    expect(h.events).toContain("cleanup");
    expect(h.events).not.toContain("intent");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("retries a rejected intent write when no durable intent exists", async () => {
    const h = harness();
    h.setIntentWriteSucceeds(false);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("retry");
    expect(h.getStatus()).toBe("not_started");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("rechecks authorization after preparation and blocks a revoked run", async () => {
    const h = harness();
    h.setRevokeDuringPrepare(true);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("unauthorized");
    expect(h.events).not.toContain("intent");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("depends on atomic consent fencing when revocation races with the second check", async () => {
    const h = harness();
    h.setConsentGranted(false);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("retry");
    expect(h.events).toContain("intent");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("leaves the message unacknowledged when preflight crashes before intent", async () => {
    const h = harness();
    h.setPrepareThrows(true);
    await expect(handleQueuedApplication(message(), h.ports)).rejects.toThrow("preflight failed");
    expect(h.events).not.toContain("intent");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
    expect(h.events.slice(-2)).toEqual(["cleanup", "release"]);
  });

  it("holds a crash after intent for reconciliation and never clicks on redelivery", async () => {
    const h = harness();
    h.setClickThrows(true);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).toContain("uncertain");
    expect(h.events).not.toContain("ack");
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("prepare");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("also holds a crash between intent and the final click", async () => {
    const h = harness();
    h.setFailsBeforeClick(true);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).toContain("intent");
    expect(h.events).not.toContain("click");
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("never acknowledges while the private browser remains open", async () => {
    const h = harness();
    h.setBrowserCloseThrows(true);
    await expect(handleQueuedApplication(message(), h.ports)).rejects.toThrow("browser cleanup failed");
    expect(h.getStatus()).toBe("confirmed");
    expect(h.events).toContain("cleanup");
    expect(h.events).not.toContain("ack");
    h.setBrowserCloseThrows(false);
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("already_confirmed");
    expect(h.events).not.toContain("click");
    expect(h.events).toContain("ack");
  });

  it("rejects mismatched exact-job evidence without acknowledging", async () => {
    const h = harness();
    h.setClickResult({ evidence, job: { ...job, requisitionId: "other" } });
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("verify");
    expect(h.events).not.toContain("receipt-stored");
    expect(h.events).not.toContain("ack");
  });

  it("recovers an SQS ack failure after confirmation without a second click", async () => {
    const h = harness();
    h.setAckThrows(true);
    await expect(handleQueuedApplication(message(), h.ports)).rejects.toThrow("SQS delete failed");
    expect(h.getStatus()).toBe("confirmed");
    h.setAckThrows(false);
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("already_confirmed");
    expect(h.events).not.toContain("click");
  });

  it("acks a confirmed redelivery after consent revocation without loading profile data", async () => {
    const h = harness();
    h.setAckThrows(true);
    await expect(handleQueuedApplication(message(), h.ports)).rejects.toThrow("SQS delete failed");
    h.setAckThrows(false);
    h.setCurrentConsent(false);
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("already_confirmed");
    expect(h.events).toContain("owns-run");
    expect(h.events).toContain("ack");
    expect(h.events).not.toContain("has-consent");
    expect(h.events).not.toContain("load-profile-id");
    expect(h.events).not.toContain("restore");
    expect(h.events).not.toContain("click");
  });

  it("blocks a new attempt when consent was revoked before profile access", async () => {
    const h = harness();
    h.setCurrentConsent(false);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("unauthorized");
    expect(h.events).toContain("owns-run");
    expect(h.events).not.toContain("load-profile-id");
    expect(h.events).not.toContain("restore");
    expect(h.events).not.toContain("intent");
    expect(h.events).not.toContain("ack");
  });

  it("does not acknowledge before private profile cleanup and lease release", async () => {
    const h = harness();
    expect(await handleQueuedApplication(message(), h.ports)).toBe("confirmed");
    expect(h.events.indexOf("cleanup")).toBeLessThan(h.events.indexOf("ack"));
    expect(h.events.indexOf("release")).toBeLessThan(h.events.indexOf("ack"));
    const bad = harness();
    bad.setCleanupThrows(true);
    await expect(handleQueuedApplication(message(), bad.ports)).rejects.toThrow("cleanup failed");
    expect(bad.events).not.toContain("ack");
  });

  it("retains a stable receipt pointer when confirmation loses the lease after a click", async () => {
    const h = harness();
    h.setConfirmSucceeds(false);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.getStoredArtifactId()).toBe(reservedReceiptId);
    expect(h.events).not.toContain("ack");
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("click");
    expect(h.getStoredArtifactId()).toBe(reservedReceiptId);
  });

  it("never re-clicks after a broker receipt write fails after the first submit", async () => {
    const h = harness();
    h.ports.vault.put = async () => { throw new Error("PreconditionFailed"); };
    await expect(handleQueuedApplication(message(), h.ports)).rejects.toThrow("PreconditionFailed");
    expect(h.events).toContain("click");
    expect(h.events).not.toContain("ack");
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("click");
    expect(h.events).not.toContain("ack");
  });

  it("holds a synthetic after-intent crash without a click on redelivery", async () => {
    const h = harness({ provider: "synthetic", employerId: "fixture", requisitionId: "alpha" });
    h.ports.syntheticProbe = { checkpoint(stage) {
      if (stage === "after_intent") throw new Error("simulated task exit 86");
    } };
    await expect(handleQueuedApplication(message(), h.ports)).rejects.toThrow("task exit 86");
    expect(h.events).toContain("intent");
    expect(h.events).not.toContain("click");
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("needs_reconciliation");
    expect(h.events).not.toContain("click");
  });

  it("repairs a synthetic after-confirmation crash without a second click", async () => {
    const h = harness({ provider: "synthetic", employerId: "fixture", requisitionId: "beta" });
    h.ports.syntheticProbe = { checkpoint(stage) {
      if (stage === "after_confirmation") throw new Error("simulated task exit 86");
    } };
    await expect(handleQueuedApplication(message(), h.ports)).rejects.toThrow("task exit 86");
    expect(h.events).toContain("confirmed");
    expect(h.events).toContain("click");
    expect(h.events).not.toContain("ack");
    h.events.length = 0;
    expect(await handleQueuedApplication(message(), h.ports)).toBe("already_confirmed");
    expect(h.events).not.toContain("click");
    expect(h.events).toContain("ack");
  });

  it("rejects discovery messages before acquiring a candidate lease", async () => {
    const h = harness();
    const discovery = encodeCloudRunEnvelope({ version: 1, candidateId, runId,
      kind: "discover", scheduledAt: "2026-11-26T20:00:00Z" });
    await expect(handleQueuedApplication({ body: discovery.body, receiptHandle: "sqs" }, h.ports))
      .rejects.toThrow("Discovery messages");
    expect(h.events).toEqual([]);
  });

  it("denies a run for another candidate before lease or vault access", async () => {
    const h = harness();
    h.setOwned(false);
    expect(await handleQueuedApplication(message(), h.ports)).toBe("unauthorized");
    expect(h.events).toEqual(["owns-run"]);
  });

  it("never emits candidate data through console logging", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await handleQueuedApplication(message(), harness().ports);
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

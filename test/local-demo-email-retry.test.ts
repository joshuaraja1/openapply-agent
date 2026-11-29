import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeVerificationMailbox, VerificationService, type VerificationState }
  from "../src/auth/verification-service.js";
import { LocalDemoWorkflow, type FixtureDriver } from "../src/demo/local-workflow.js";
import { MemoryApplicationStateStore } from "../src/storage/contracts.js";

describe("fixture email expiry and retry", () => {
  it("fences a racing claim and creates a fresh correlated request after human retry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openapply-email-retry-"));
    const workflow = new LocalDemoWorkflow(join(directory, "workflow.sqlite"));
    const mailbox = new FakeVerificationMailbox();
    const verification = new VerificationService(mailbox,
      new MemoryApplicationStateStore<VerificationState>());
    const requestedIds: string[] = [];
    const enteredCodes: string[] = [];
    const driver: FixtureDriver = {
      async prepare() { return { kind: "waiting-email", checkpoint: { page: "review" } }; },
      async requestVerification(application, requestId) {
        requestedIds.push(requestId);
        if (requestedIds.length === 1) return; // First fixture code never arrived.
        mailbox.deliver({ id: `fixture-mail-${requestId}`, receivedAt: new Date().toISOString(),
          from: "verify@fictional-works.example", to: [application.applicant.email],
          subject: `Fictional Works verification req-${application.id}-${requestId}`,
          bodyText: "Your verification code is 123456." });
      },
      async completeVerification(_application, code) { enteredCodes.push(code); },
      async submit() { throw new Error("Submit is outside this test"); },
      async findReceipt() { return null; },
    };
    try {
      workflow.enqueue("fictional-user", { id: "application-email", jobId: "fixture-email",
        applicant: { name: "Avery Example", email: "avery@example.invalid" },
        resumePath: "/fictional/resume.pdf" });
      const first = workflow.claimNext("worker-1")!;
      const waiting = await workflow.prepareClaimed(first.id, "worker-1", first.leaseEpoch, driver);
      const firstRequestId = waiting.checkpoint?.emailRequestId;
      expect(typeof firstRequestId).toBe("string");
      const stale = { ...waiting.checkpoint,
        emailRequestedAt: new Date(Date.now() - 600_000).toISOString() };
      workflow.db.prepare("UPDATE demo_applications SET checkpoint_json=? WHERE id=?")
        .run(JSON.stringify(stale), waiting.id);
      await workflow.startEmail(waiting.id, verification, driver);

      const originalReconcile = verification.reconcile.bind(verification);
      verification.reconcile = async (...args) => {
        const result = await originalReconcile(...args);
        workflow.db.prepare(`UPDATE demo_applications SET lease_epoch=lease_epoch+1,
          lease_owner='worker-racing',lease_expires_at=? WHERE id=?`)
          .run(Date.now() + 30_000, waiting.id);
        return result;
      };
      const raced = await workflow.resumeEmail(waiting.id, verification, driver, "worker-stale");
      expect(raced.stage).toBe("WAITING_EMAIL");
      expect(raced.interventionId).toBeUndefined();

      verification.reconcile = originalReconcile;
      workflow.db.prepare("UPDATE demo_applications SET lease_owner=NULL,lease_expires_at=NULL WHERE id=?")
        .run(waiting.id);
      const expired = await workflow.resumeEmail(waiting.id, verification, driver, "worker-2");
      expect(expired.stage).toBe("WAITING_HUMAN");
      expect(expired.blocker).toBe("Email code expired");

      workflow.resumeHuman(waiting.id, expired.interventionId!, "human-retry-event");
      const retried = workflow.claimNext("worker-3")!;
      const waitingAgain = await workflow.prepareClaimed(retried.id, "worker-3",
        retried.leaseEpoch, driver);
      const nextRequestId = waitingAgain.checkpoint?.emailRequestId;
      expect(nextRequestId).not.toBe(firstRequestId);
      await workflow.startEmail(waitingAgain.id, verification, driver);
      const ready = await workflow.resumeEmail(waitingAgain.id, verification, driver, "worker-4");
      expect(ready.stage).toBe("READY_TO_SUBMIT");
      expect(requestedIds).toEqual([firstRequestId, nextRequestId]);
      expect(enteredCodes).toEqual(["123456"]);
      expect((await verification.status(nextRequestId as string, "fictional-user",
        waitingAgain.id)).status).toBe("consumed");
    } finally {
      workflow.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { StoredFakeVerificationMailbox, VerificationService }
  from "../src/auth/verification-service.js";
import { startFixtureAtsServer } from "../src/demo/fixture-browser.js";
import { LocalDemoWorkflow } from "../src/demo/local-workflow.js";
import { EncryptedApplicationStateStore } from "../src/storage/encrypted-state.js";

const execFileAsync = promisify(execFile);

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("fixture email application lifecycle", () => {
  it("parks two email applications, submits another job, then restarts workers to verify both once", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openapply-email-lifecycle-"));
    const key = randomBytes(32);
    const keyPath = join(directory, "fixture.key");
    const databasePath = join(directory, "workflow.sqlite");
    const mailboxPath = join(directory, "fake-mailbox.enc.json");
    const mailbox = new StoredFakeVerificationMailbox(
      new EncryptedApplicationStateStore(mailboxPath, key));
    const server = await startFixtureAtsServer({ deliverVerification: message => mailbox.deliver(message) });
    try {
      await writeFile(keyPath, key, { mode: 0o600 });
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([500, 700]);
      page.drawText("Avery Example", { x: 40, y: 640,
        font: await pdf.embedFont(StandardFonts.Helvetica) });
      const resumePath = join(directory, "fictional-resume.pdf");
      await writeFile(resumePath, await pdf.save(), { mode: 0o600 });
      const workflow = new LocalDemoWorkflow(databasePath);
      const applicant = { name: "Avery Example", email: "avery@example.invalid" };
      workflow.enqueue("fictional-user", { id: "application-a-email", jobId: "fixture-email",
        applicant, resumePath });
      workflow.enqueue("fictional-user", { id: "application-b-email", jobId: "fixture-second-email",
        applicant, resumePath });
      workflow.enqueue("fictional-user", { id: "application-z-b", jobId: "fixture-b",
        applicant, resumePath });
      workflow.close();

      const worker = async () => {
        const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx",
          "src/demo/email-worker-cli.ts", databasePath, server.baseUrl, keyPath],
        { cwd: process.cwd(), timeout: 45_000 });
        return JSON.parse(stdout) as Array<{ id: string; stage: string }>;
      };
      const requestIdFor = (applicationId: string): string => {
        const saved = new LocalDemoWorkflow(databasePath);
        try {
          const id = saved.get(applicationId)?.checkpoint?.emailRequestId;
          if (typeof id !== "string") throw new Error("Fixture email request ID missing");
          return id;
        } finally { saved.close(); }
      };
      const first = await worker();
      expect(first.find((entry) => entry.id === "application-a-email")?.stage).toBe("WAITING_EMAIL");
      const request = new VerificationService(mailbox, new EncryptedApplicationStateStore(
        join(directory, "verification-requests.enc.json"), key));
      expect((await request.status(requestIdFor("application-a-email"), "fictional-user",
        "application-a-email")).status).toBe("pending");
      expect((await mailbox.listSince(new Date(Date.now() - 60_000).toISOString()))).toHaveLength(1);

      const second = await worker();
      expect(second.find((entry) => entry.id === "application-b-email")?.stage).toBe("WAITING_EMAIL");
      expect((await request.status(requestIdFor("application-b-email"), "fictional-user",
        "application-b-email")).status).toBe("pending");
      expect((await mailbox.listSince(new Date(Date.now() - 60_000).toISOString()))).toHaveLength(2);

      const third = await worker();
      expect(third.find((entry) => entry.id === "application-z-b")?.stage).toBe("SUBMITTED");
      expect(third.find((entry) => entry.id === "application-b-email")?.stage).toBe("WAITING_EMAIL");
      expect(second.find((entry) => entry.id === "application-a-email")?.stage).toBe("WAITING_EMAIL");
      expect(server.submissionRequests.get("application-a-email")).toBeUndefined();

      const fourth = await worker();
      expect(fourth.find((entry) => entry.id === "application-a-email")?.stage).toBe("SUBMITTED");
      expect(fourth.find((entry) => entry.id === "application-b-email")?.stage).toBe("WAITING_EMAIL");
      const fifth = await worker();
      expect(fifth.find((entry) => entry.id === "application-b-email")?.stage).toBe("SUBMITTED");
      expect(server.verifiedEmail.has("application-a-email")).toBe(true);
      expect(server.verifiedEmail.has("application-b-email")).toBe(true);
      expect(server.submissionRequests.get("application-a-email")).toBe(1);
      expect(server.submissionRequests.get("application-b-email")).toBe(1);
      expect(server.submissionRequests.get("application-z-b")).toBe(1);
      const saved = new LocalDemoWorkflow(databasePath);
      expect(saved.get("application-a-email")?.receipt?.jobId).toBe("fixture-email");
      expect(saved.get("application-b-email")?.receipt?.jobId).toBe("fixture-second-email");
      saved.close();
      expect((await request.status(requestIdFor("application-a-email"), "fictional-user",
        "application-a-email")).status).toBe("consumed");
      expect((await request.status(requestIdFor("application-b-email"), "fictional-user",
        "application-b-email")).status).toBe("consumed");
      expect((await worker()).find((entry) => entry.id === "application-a-email")?.stage).toBe("SUBMITTED");
      expect(server.submissionRequests.get("application-a-email")).toBe(1);
      expect(server.submissionRequests.get("application-b-email")).toBe(1);
    } finally {
      await server.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 120_000);
});

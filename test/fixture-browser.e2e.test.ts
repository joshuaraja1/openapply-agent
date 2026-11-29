import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { FixtureBrowserAdapter, startFixtureAtsServer, type FixtureApplication } from "../src/demo/fixture-browser.js";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("loopback fixture browser", () => {
  it("parks A, submits B, and reconstructs A after an adapter restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-fixture-browser-"));
    const server = await startFixtureAtsServer();
    let adapter = new FixtureBrowserAdapter(server.baseUrl);
    try {
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([500, 700]);
      page.drawText("Fictional Applicant", { x: 40, y: 640, font: await pdf.embedFont(StandardFonts.Helvetica) });
      const resumePath = join(root, "fictional-resume.pdf");
      await writeFile(resumePath, await pdf.save());
      const applicant = { name: "Fictional Applicant", email: "fictional@example.test" };
      const a: FixtureApplication = { id: "application-a", jobId: "fixture-a", applicant, resumePath };
      const b: FixtureApplication = { id: "application-b", jobId: "fixture-b", applicant, resumePath };

      const aReady = await adapter.prepare(a);
      expect(aReady.kind).toBe("waiting-human");
      expect(await adapter.findReceipt(a)).toBeNull();
      expect((await adapter.prepare(b)).kind).toBe("ready");
      const bReceipt = await adapter.submit(b, "attempt-b");
      expect(bReceipt.jobId).toBe("fixture-b");
      expect(server.submissionRequests.get(b.id)).toBe(1);

      const handoffPage = await adapter.manualChallengePage(a);
      await handoffPage.getByRole("button", { name: "I completed the simulated challenge" }).click();
      await handoffPage.locator("#challenge").waitFor({ state: "detached" });
      await adapter.close();
      adapter = new FixtureBrowserAdapter(server.baseUrl);
      expect((await adapter.prepare(a)).kind).toBe("ready");
      const aReceipt = await adapter.submit(a, "attempt-a");
      expect(aReceipt.jobId).toBe("fixture-a");
      expect(server.submissionRequests.get(a.id)).toBe(1);
      expect(await adapter.findReceipt(a)).toEqual(aReceipt);
      expect(await adapter.findReceipt(b)).toEqual(bReceipt);
      expect(server.submissions.size).toBe(2);
    } finally {
      await adapter.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("rejects a non-loopback fixture origin", () => {
    expect(() => new FixtureBrowserAdapter("https://example.com")).toThrow(/loopback/);
  });

  it("rejects a changed PDF after preparation without clicking Submit", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-fixture-resume-"));
    const server = await startFixtureAtsServer();
    const adapter = new FixtureBrowserAdapter(server.baseUrl);
    try {
      const first = await PDFDocument.create();
      first.addPage([500, 700]);
      const resumePath = join(root, "fictional-resume.pdf");
      await writeFile(resumePath, await first.save());
      const application: FixtureApplication = { id: "resume-change", jobId: "fixture-b",
        applicant: { name: "Fictional Applicant", email: "fictional@example.test" }, resumePath };
      const prepared = await adapter.prepare(application);
      expect(prepared.kind).toBe("ready");
      const second = await PDFDocument.create();
      second.addPage([600, 800]);
      await writeFile(resumePath, await second.save());
      await expect(adapter.submit({ ...application, checkpoint: prepared.checkpoint }, "attempt-changed"))
        .rejects.toThrow(/resume changed/);
      expect(server.submissionRequests.get(application.id)).toBeUndefined();
    } finally {
      await adapter.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

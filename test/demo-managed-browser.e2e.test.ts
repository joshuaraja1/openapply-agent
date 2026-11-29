import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { LocalBrowserSessionManager } from "../src/demo/browser-session-manager.js";
import { FixtureBrowserAdapter, startFixtureAtsServer } from "../src/demo/fixture-browser.js";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("managed browser with real fixture pages", () => {
  it("retains parked A, allows B, and fences A's old controller after handoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-managed-demo-"));
    const server = await startFixtureAtsServer();
    const pdf = await PDFDocument.create(); pdf.addPage();
    const resumePath = join(root, "fictional-resume.pdf");
    await writeFile(resumePath, await pdf.save());
    const manager = new LocalBrowserSessionManager();
    const owner = "fictional-user";
    const applicant = { name: "Avery Example", email: "avery@example.invalid" };
    const a = { id: "application-a", jobId: "fixture-a", applicant, resumePath };
    const b = { id: "application-b", jobId: "fixture-b", applicant, resumePath };
    const profileA = join(root, "profile-a"); const profileB = join(root, "profile-b");
    await mkdir(profileA, { mode: 0o700 }); await mkdir(profileB, { mode: 0o700 });
    let aSession: string | undefined; let bSession: string | undefined;
    try {
      aSession = (await manager.open(owner, a.id, { profileDirectory: profileA, headless: true })).id;
      bSession = (await manager.open(owner, b.id, { profileDirectory: profileB, headless: true })).id;
      const first = manager.acquireController(owner, aSession);
      const parked = await manager.runContextAction(owner, aSession, first.token, async (context, page) => {
        const adapter = new FixtureBrowserAdapter(server.baseUrl, { context, page, applicationId: a.id });
        return adapter.prepare(a);
      });
      expect(parked.kind).toBe("waiting-human");
      manager.releaseController(owner, aSession, first.token);
      const human = manager.acquireHandoff(owner, aSession);
      const second = manager.acquireController(owner, bSession);
      const receiptB = await manager.runContextAction(owner, bSession, second.token, async (context, page) => {
        const adapter = new FixtureBrowserAdapter(server.baseUrl, { context, page, applicationId: b.id });
        expect((await adapter.prepare(b)).kind).toBe("ready");
        return adapter.submit(b, "attempt-b");
      });
      expect(receiptB.jobId).toBe(b.jobId);
      manager.releaseController(owner, bSession, second.token);
      await manager.runHandoffAction(owner, aSession, human.token, async page => {
        expect(page.url()).toBe(`${server.baseUrl}/apply/${a.jobId}/review?applicationId=${a.id}`);
        await page.getByRole("button", { name: "I completed the simulated challenge" }).click();
        await page.locator("#challenge").waitFor({ state: "detached" });
      });
      manager.releaseHandoff(owner, aSession, human.token);
      const restarted = manager.acquireController(owner, aSession);
      await expect(manager.runAction(owner, aSession, first.token, async () => {}))
        .rejects.toThrow("Stale browser controller");
      const receiptA = await manager.runContextAction(owner, aSession, restarted.token, async (context, page) => {
        const adapter = new FixtureBrowserAdapter(server.baseUrl, { context, page, applicationId: a.id });
        expect((await adapter.prepare(a)).kind).toBe("ready");
        return adapter.submit(a, "attempt-a");
      });
      expect(receiptA.jobId).toBe(a.jobId);
      expect(server.submissionRequests.get(a.id)).toBe(1);
      expect(server.submissionRequests.get(b.id)).toBe(1);
    } finally {
      if (aSession) await manager.close(owner, aSession).catch(() => {});
      if (bSession) await manager.close(owner, bSession).catch(() => {});
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { FixtureBrowserAdapter, startFixtureAtsServer } from "../src/demo/fixture-browser.js";
import { LocalDemoWorkflow } from "../src/demo/local-workflow.js";

const execFileAsync = promisify(execFile);

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("durable workflow and real fixture browser", () => {
  it("parks A, completes B, restarts the worker, then resumes A after manual action", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-fixture-workflow-"));
    const server = await startFixtureAtsServer();
    const dbPath = join(root, "workflow.sqlite");
    const pdf = await PDFDocument.create();
    pdf.addPage([500, 700]).drawText("Avery Example", { x: 40, y: 640,
      font: await pdf.embedFont(StandardFonts.Helvetica) });
    const resumePath = join(root, "fictional-resume.pdf");
    await writeFile(resumePath, await pdf.save());
    let handoffAdapter: FixtureBrowserAdapter | undefined;
    try {
      const workflow = new LocalDemoWorkflow(dbPath);
      const applicant = { name: "Avery Example", email: "avery@example.invalid" };
      workflow.enqueue("fictional-user", { id: "application-a", jobId: "fixture-a", applicant, resumePath });
      workflow.enqueue("fictional-user", { id: "application-b", jobId: "fixture-b", applicant, resumePath });
      workflow.close();
      const worker = async (command: string, ...args: string[]) => {
        const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx",
          "test/helpers/local-demo-browser-worker.ts", dbPath, server.baseUrl, command, ...args],
        { cwd: process.cwd(), timeout: 45_000 });
        return JSON.parse(stdout) as Array<{ id: string; stage: string }>;
      };

      expect((await worker("run-one")).find((item) => item.id === "application-a")?.stage)
        .toBe("WAITING_HUMAN");
      expect((await worker("run-one")).find((item) => item.id === "application-b")?.stage)
        .toBe("SUBMITTED");
      const reopened = new LocalDemoWorkflow(dbPath);
      const parked = reopened.get("application-a")!;
      expect(parked.checkpoint?.resumeName).toBe("fictional-resume.pdf");
      expect(reopened.get("application-b")?.receipt?.jobId).toBe("fixture-b");
      reopened.close();

      handoffAdapter = new FixtureBrowserAdapter(server.baseUrl);
      const page = await handoffAdapter.manualChallengePage(parked);
      await page.getByRole("button", { name: "I completed the simulated challenge" }).click();
      await page.locator("#challenge").waitFor({ state: "detached" });
      await handoffAdapter.close(); handoffAdapter = undefined;

      await worker("resume", "application-a", parked.interventionId!);
      expect((await worker("run-one")).find((item) => item.id === "application-a")?.stage)
        .toBe("SUBMITTED");
      expect(server.submissionRequests.get("application-a")).toBe(1);
      expect(server.submissionRequests.get("application-b")).toBe(1);
      expect(server.submissions.size).toBe(2);
    } finally {
      await handoffAdapter?.close();
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});

import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("online application board", () => {
  it("shows uncertain separately from verified and treats posting metadata as text", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const html = (await readFile("cloud/staging-login/index.html", "utf8"))
        .replace('<script type="module" src="/login.js"></script>', "")
        .replace('id="workspace" class="workspace" hidden', 'id="workspace" class="workspace"');
      const source = await readFile("cloud/staging-login/application-board.js", "utf8");
      await page.setContent(html);
      await page.evaluate(() => {
        (window as unknown as { calls: string[] }).calls = [];
        window.fetch = async (url) => {
          (window as unknown as { calls: string[] }).calls.push(String(url));
          return new Response(JSON.stringify({ applications: [
            { runId: "22222222-2222-4222-8222-222222222222", createdAt: "2026-11-26T20:00:00.000Z",
              state: "needs_reconciliation", title: '<img src=x onerror="window.xss=1"> Engineer',
              company: "Example", officialUrl: "https://job-boards.greenhouse.io/example/jobs/123" },
            { runId: "33333333-3333-4333-8333-333333333333", createdAt: "2026-11-26T21:00:00.000Z",
              state: "confirmed", title: "Researcher", company: "Example" },
          ], nextCursor: null }));
        };
      });
      await page.addScriptTag({ type: "module", content:
        `${source}\nattachApplicationBoard({ getIdToken: () => "signed.in.token" });` });
      await page.getByText("Submission outcome uncertain; checking employer receipt").waitFor();
      expect(await page.getByText("Submitted; employer receipt verified").count()).toBe(1);
      expect(await page.locator("#application-board-list img").count()).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { xss?: number }).xss)).toBeUndefined();
      expect(await page.evaluate(() => (window as unknown as { calls: string[] }).calls))
        .toEqual(["/api/applications/board"]);
    } finally { await browser.close(); }
  });
});

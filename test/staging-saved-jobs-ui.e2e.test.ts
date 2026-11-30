import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("signed-in saved jobs", () => {
  it("saves a verified match, shows it online, then removes it without running an application", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const html = (await readFile("cloud/staging-login/index.html", "utf8"))
        .replace('<script type="module" src="/login.js"></script>', "");
      const jobs = await readFile("cloud/staging-login/jobs.js", "utf8");
      const savedJobs = await readFile("cloud/staging-login/saved-jobs.js", "utf8");
      await page.setContent(html);
      await page.locator('#workspace').evaluate(element => { element.removeAttribute('hidden'); });
      await page.evaluate(() => {
        const id = "00000000-0000-5000-8000-000000000001";
        const state = { saved: false, calls: [] as unknown[] };
        (window as unknown as { fixture: typeof state }).fixture = state;
        window.fetch = async (url, init) => {
          const path = String(url);
          state.calls.push({ path, method: init?.method, headers: init?.headers,
            body: init?.body });
          if (path.startsWith("/api/jobs/matches")) return new Response(JSON.stringify({
            jobs: [{ leadId: id, title: '<img src=x onerror="window.xss=1"> Engineer',
              company: "Example Co", location: "Remote", provider: "greenhouse",
              officialUrl: "https://job-boards.greenhouse.io/example/jobs/123" }],
            nextPage: null }), { status: 200 });
          if (path.startsWith("/api/jobs/saved")) return new Response(JSON.stringify({
            jobs: state.saved ? [{ leadId: id, title: "Engineer",
              company: "Example Co", location: "Remote", provider: "greenhouse",
              officialUrl: "https://job-boards.greenhouse.io/example/jobs/123",
              available: true }] : [], nextCursor: null }), { status: 200 });
          if (path === "/api/jobs/choice") {
            const choice = JSON.parse(String(init?.body));
            state.saved = choice.action === "save";
            return new Response(JSON.stringify({ leadId: id,
              state: state.saved ? "saved" : "dismissed" }), { status: 200 });
          }
          throw new Error("Unexpected request");
        };
      });
      await page.addScriptTag({ type: "module", content:
        `${savedJobs}\nattachSavedJobs({ getIdToken: () => "signed.in.token" });` });
      await page.addScriptTag({ type: "module", content:
        `${jobs}\nattachJobMatches({ getIdToken: () => "signed.in.token" }, true);` });
      await page.getByRole("button", { name: "Save job" }).click();
      await page.locator("#saved-jobs-list .job-card").waitFor();
      expect(await page.locator("#jobs-list img").count()).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { xss?: number }).xss)).toBeUndefined();
      await page.getByRole("button", { name: "Remove saved job" }).click();
      await expect.poll(() => page.locator("#saved-jobs-list .job-card").count()).toBe(0);
      const calls = await page.evaluate(() => (window as unknown as {
        fixture: { calls: Array<{ path: string; method?: string; body?: string }> };
      }).fixture.calls);
      expect(calls.filter(call => call.path === "/api/jobs/choice")
        .map(call => JSON.parse(call.body ?? "{}").action)).toEqual(["save", "dismiss"]);
      expect(calls.every(call => call.path.startsWith("/api/jobs/"))).toBe(true);
    } finally { await browser.close(); }
  });
});

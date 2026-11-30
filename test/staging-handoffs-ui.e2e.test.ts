import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("staging handoff review UI", () => {
  it("shows safe exact posting and only retries from a newly saved profile after explicit click", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const html = (await readFile("cloud/staging-login/index.html", "utf8"))
        .replace('<script type="module" src="/login.js"></script>', "")
        .replace('id="workspace" class="workspace" hidden', 'id="workspace" class="workspace"');
      const source = await readFile("cloud/staging-login/handoffs.js", "utf8");
      await page.setContent(html);
      await page.evaluate(() => {
        (window as unknown as { calls: Array<{ url: string; body?: string }> }).calls = [];
        window.fetch = async (url, init) => {
          (window as unknown as { calls: Array<{ url: string; body?: string }> }).calls
            .push({ url: String(url), body: String(init?.body ?? "") });
          if (url === "/api/applications/handoffs") return new Response(JSON.stringify({ handoffs: [{
            runId: "9d24cb92-32e1-4e84-9420-ef436f42abf8",
            blockerCodes: ["unknown-required-field"], createdAt: "2026-11-26T20:00:00.000Z",
            title: '<img src=x onerror="window.xss=1"> Engineer', company: "Example",
            officialUrl: "https://job-boards.greenhouse.io/example/jobs/123",
            job: { provider: "greenhouse", employerId: "example", requisitionId: "123" },
          }] }), { status: 200 });
          return new Response(JSON.stringify({ runId: "22222222-2222-4222-8222-222222222222",
            candidateId: "candidate-a" }), { status: 201 });
        };
        Object.defineProperty(crypto, "randomUUID", {
          value: () => "22222222-2222-4222-8222-222222222222",
        });
      });
      await page.addScriptTag({ type: "module", content:
        `${source}\nattachApplicationHandoffs({ getIdToken: () => "signed.in.token" });` });
      await page.locator(".job-card").waitFor();
      expect(await page.locator(".job-card img").count()).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { xss?: number }).xss)).toBeUndefined();
      expect(await page.getByRole("link", { name: "View exact employer posting" }).getAttribute("href"))
        .toBe("https://job-boards.greenhouse.io/example/jobs/123");
      await page.getByRole("button", { name: "Update and review my profile" }).click();
      expect(await page.locator("#handoffs-create-retry").isEnabled()).toBe(false);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("openapply:profile-saved", {
        detail: { artifactId: "11111111-1111-4111-8111-111111111111", candidateId: "candidate-a" },
      })));
      await page.getByRole("button", { name: "Create a new run from my reviewed profile" }).click();
      await page.getByText("New reviewed run created. It has not been queued or submitted to the employer.").waitFor();
      const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ url: string; body?: string }> }).calls);
      const post = calls.find(call => call.url === "/api/applications/reviewed-retry");
      expect(post).toBeDefined();
      expect(JSON.parse(post!.body!)).toEqual({
        blockedRunId: "9d24cb92-32e1-4e84-9420-ef436f42abf8",
        newRunId: "22222222-2222-4222-8222-222222222222",
        reviewedProfileArtifactId: "11111111-1111-4111-8111-111111111111",
        acknowledgement: "I reviewed and updated my application facts",
      });
    } finally { await browser.close(); }
  });
});

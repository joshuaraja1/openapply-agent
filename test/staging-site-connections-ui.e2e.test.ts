import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("staging site connections UI", () => {
  it("renders only safe metadata and requires two clicks to disconnect", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const html = (await readFile("cloud/staging-login/index.html", "utf8"))
        .replace('<script type="module" src="/login.js"></script>', "")
        .replace('id="workspace" class="workspace" hidden', 'id="workspace" class="workspace"');
      const source = await readFile("cloud/staging-login/site-connections.js", "utf8");
      await page.setContent(html);
      await page.evaluate(() => {
        let disconnected = false;
        (window as unknown as { calls: Array<{ url: string; body?: string }> }).calls = [];
        window.fetch = async (url, init) => {
          (window as unknown as { calls: Array<{ url: string; body?: string }> }).calls
            .push({ url: String(url), body: String(init?.body ?? "") });
          if (url === "/api/candidates/site-connections") {
            return new Response(JSON.stringify({ supportedSites: [{
              name: '<img src=x onerror="window.xss=1">', host: "jobs.example.com",
            }], connections: disconnected ? [] : [{ host: "jobs.example.com", status: "active",
              expiresAt: "2026-12-10T00:00:00Z" }] }), { status: 200 });
          }
          if (url === "/api/candidates/site-connections/disconnect") {
            disconnected = true;
            return new Response(JSON.stringify({ state: "revoked" }), { status: 200 });
          }
          return new Response(JSON.stringify({ handoffPath: "https://evil.example/steal" }), { status: 200 });
        };
      });
      await page.addScriptTag({ type: "module", content:
        `${source}\nattachSiteConnections({ getIdToken: () => "signed.in.token" });` });
      await page.getByText("1 site connection listed.").waitFor();
      expect(await page.locator("#site-connections img").count()).toBe(0);
      expect(await page.evaluate(() => (window as unknown as { xss?: number }).xss)).toBeUndefined();
      await page.getByRole("button", { name: "Disconnect", exact: true }).click();
      expect(await page.evaluate(() => (window as unknown as { calls: Array<{ url: string }> }).calls
        .filter(call => call.url.endsWith("/disconnect")).length)).toBe(0);
      await page.getByRole("button", { name: "Confirm disconnect" }).click();
      await page.getByText("No sites connected.").waitFor();
      const calls = await page.evaluate(() => (window as unknown as { calls: Array<{ url: string; body?: string }> }).calls);
      const disconnect = calls.find(call => call.url.endsWith("/disconnect"));
      expect(JSON.parse(disconnect!.body!)).toEqual({ siteHost: "jobs.example.com" });

      await page.locator("#site-connections-choice").selectOption("jobs.example.com");
      await page.getByRole("button", { name: "Connect site" }).click();
      await page.getByText("Cloud site sign-in is unavailable. Try again later.").waitFor();
      expect(page.url()).toBe("about:blank");
    } finally { await browser.close(); }
  });
});

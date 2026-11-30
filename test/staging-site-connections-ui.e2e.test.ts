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
  it("opens the replacement browser after queued edits and checkpoint polling", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const html = (await readFile("cloud/staging-login/index.html", "utf8"))
        .replace('<script type="module" src="/login.js"></script>', "")
        .replace('id="workspace" class="workspace" hidden', 'id="workspace" class="workspace"');
      const source = await readFile("cloud/staging-login/site-connections.js", "utf8");
      await page.setContent(html);
      await page.evaluate(() => {
        let saves = 0;
        const calls: Array<{ url: string; body: string }> = [];
        Object.assign(window, { relayCalls: calls });
        window.fetch = async (url, init) => {
          calls.push({ url: String(url), body: String(init?.body ?? "") });
          if (new Headers(init?.headers).get("authorization") !== "Bearer signed.in.token") {
            return new Response(null, { status: 401 });
          }
          if (url === "/api/candidates/site-connections") {
            return Response.json({ supportedSites: [{ name: "Sandbox", host: "site-browser-fixture.example.test" }],
              connections: [] });
          }
          if (url === "/api/candidates/site-connections/connect") {
            return Response.json({ handoffPath: "/site-connect/00000000-0000-4000-8000-000000000123" });
          }
          if (String(url).endsWith("/save")) {
            return Response.json(++saves === 1 ? { state: "stopping" }
              : { state: "restarting", handoffId: "00000000-0000-4000-8000-000000000226" }, { status: 202 });
          }
          if (String(url).startsWith("/api/site-browser/")) {
            if (init?.method === "POST") return new Response(null, { status: 204 });
            const frame = document.createElement("canvas");
            frame.width = 560;
            frame.height = 240;
            const image = await new Promise<Blob | null>(resolve => frame.toBlob(resolve, "image/jpeg"));
            return new Response(image, { headers: { "content-type": "image/jpeg" } });
          }
          return new Response(null, { status: 404 });
        };
      });
      await page.addScriptTag({ type: "module", content:
        `${source}\nattachSiteConnections({ getIdToken: () => "signed.in.token" }, true);` });
      await page.locator("#site-connections-choice").selectOption("site-browser-fixture.example.test");
      await page.getByRole("button", { name: "Connect site" }).click();
      await page.getByText("Private browser ready for site-browser-fixture.example.test.").waitFor();
      const screen = page.locator("#site-browser-screen");
      await screen.focus();
      await screen.press("X");
      await screen.press("Y");
      await page.getByRole("button", { name: "Save site session" }).click();
      await page.getByText("Draft saved. Waiting for the browser to restart…").waitFor();
      await page.waitForFunction(() =>
        (window as unknown as { relayCalls: Array<{ url: string }> }).relayCalls.some(call =>
          call.url === "/api/site-browser/00000000-0000-4000-8000-000000000226"));
      const calls = await page.evaluate(() =>
        (window as unknown as { relayCalls: Array<{ url: string; body: string }> }).relayCalls);
      const writes = calls.filter(call => call.body).map(call => JSON.parse(call.body));
      expect(writes.slice(-4)).toEqual([
        { kind: "text", text: "X" }, { kind: "text", text: "Y" },
        { acknowledgement: "Save fictional draft" }, { acknowledgement: "Save fictional draft" },
      ]);
      expect(page.url()).toBe("about:blank");
    } finally { await browser.close(); }
  });

});

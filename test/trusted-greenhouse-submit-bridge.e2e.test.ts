import { createServer } from "node:http";
import { chromium } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { createTrustedGreenhouseSubmitBridge } from
  "../src/browser/trusted-greenhouse-submit-bridge.js";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")(
  "fictional browser submit bridge", () => {
    it("blocks Chromium's POST and hands the form to the private sender once", async () => {
      let employerPosts = 0;
      const server = createServer((request, response) => {
        if (request.method === "POST") {
          employerPosts += 1;
          response.writeHead(200).end("submitted");
          return;
        }
        response.writeHead(200, { "content-type": "text/html" }).end(
          '<form method="post" action="/apply">' +
          '<input name="first_name" value="Fictional" />' +
          '<button type="submit">Submit application</button></form>' +
          '<script>document.querySelector("form").addEventListener("submit", event => {' +
          'event.preventDefault(); fetch("/apply", { method: "POST",' +
          'headers: { "content-type": "application/x-www-form-urlencoded" },' +
          'body: new URLSearchParams(new FormData(event.currentTarget)) }).catch(() => {});' +
          '});</script>');
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fixture port unavailable");
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        const sender = vi.fn(async (post: { body: Uint8Array }) => {
          expect(Buffer.from(post.body).toString()).toBe("first_name=Fictional");
          return "captured" as const;
        });
        const bridge = createTrustedGreenhouseSubmitBridge({
          candidateId: "11111111-1111-4111-8111-111111111111",
          runId: "22222222-2222-4222-8222-222222222222",
          leaseToken: "33333333-3333-4333-8333-333333333333",
          postUrl: `${baseUrl}/apply`,
        }, sender);
        const outcomes: string[] = [];
        await page.route(`${baseUrl}/apply`, async route => {
          outcomes.push(await bridge.capture(route));
        });
        await page.goto(baseUrl);
        await page.getByRole("button", { name: "Submit application" }).click();
        await expect.poll(() => outcomes.length).toBe(1);
        await page.getByRole("button", { name: "Submit application" }).click();
        await expect.poll(() => outcomes.length).toBe(2);
        expect(outcomes).toEqual(["captured", "needs_reconciliation"]);
        expect(sender).toHaveBeenCalledOnce();
        expect(employerPosts).toBe(0);
      } finally {
        await browser.close();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    }, 30_000);
  });

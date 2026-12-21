import { chromium } from "playwright";
import { startPrivateSiteBrowserOwner } from "./private-site-browser-owner.js";

const fixtureUrl = "https://site-browser-fixture.example.test/application";

export async function startFixtureSiteBrowser() {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: "block",
      acceptDownloads: false, viewport: { width: 960, height: 600 }, deviceScaleFactor: 1 });
    await context.route("**/*", route => route.request().url() === fixtureUrl
      && route.request().method() === "GET" ? route.fulfill({ contentType: "text/html",
        body: '<!doctype html><title>Fictional OpenApply test</title><h1>Fictional employer</h1><label>Application answer <textarea name="answer"></textarea></label>' })
      : route.abort("blockedbyclient"));
    const page = await context.newPage();
    await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });
    return { page, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function createBrowserServer(input: {
  browser: Awaited<ReturnType<typeof startFixtureSiteBrowser>>;
  tls: Pick<Parameters<typeof startPrivateSiteBrowserOwner>[0], "brokerCertificate" | "brokerFingerprint">;
  scope: Parameters<typeof startPrivateSiteBrowserOwner>[0]["scope"];
  expiresAtEpoch: number;
  register: Parameters<typeof startPrivateSiteBrowserOwner>[0]["register"];
  requirePending: Parameters<typeof startPrivateSiteBrowserOwner>[0]["requirePending"];
}) {
  let done!: () => void;
  const closed = new Promise<void>(resolve => { done = resolve; });
  const owner = await startPrivateSiteBrowserOwner({ page: input.browser.page, port: 9443, ...input.tls,
    scope: input.scope, expiresAtEpoch: input.expiresAtEpoch, register: input.register,
    requirePending: input.requirePending,
    async captureFixtureDraft() {
      if (input.browser.page.url() !== fixtureUrl) throw new Error("Fixture form changed");
      return input.browser.page.locator('textarea[name="answer"]').inputValue();
    }, async closeBrowser() {
      try { await input.browser.close(); } finally { done(); }
    },
  });
  const stop = () => { void owner.close().catch(() => {}); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  void closed.then(() => {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  });
  return { closed };
}

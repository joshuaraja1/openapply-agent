import type { Page } from "playwright";
import { canonicalSiteHost } from "../cloud/hosted-site-session.js";
import { siteBrowserInput, type SiteBrowserRelayScope } from "../hosted/site-browser-relay-http.js";

/** Only a fenced browser task should instantiate this relay. Browser methods
 * are not an egress policy. The task's network gateway must independently
 * enforce its approved authentication and no-submission rules. */
export function createSiteBrowserOwnerRelay(config: {
  page: Page;
  scope: SiteBrowserRelayScope;
  /** Re-read the live, pending intent and account status inside the task.
   * Once the account records Save consent, this authorization must fail. */
  requirePending(scope: SiteBrowserRelayScope): Promise<void>;
}) {
  const { page } = config;
  const scope = Object.freeze({ ...config.scope });
  const origin = `https://${canonicalSiteHost(scope.siteHost)}`;
  let inFlight: Promise<unknown> | undefined;
  let frozen = false;

  function assertPage() {
    if (page.isClosed() || page.context().pages().length !== 1
      || new URL(page.url()).origin !== origin) throw new Error("Authorized browser page unavailable");
  }

  async function run<T>(expected: SiteBrowserRelayScope, action: () => Promise<T>): Promise<T> {
    if (frozen || inFlight || expected.candidateId !== scope.candidateId
      || expected.handoffId !== scope.handoffId || expected.siteHost !== scope.siteHost
      || expected.ownerTaskArn !== scope.ownerTaskArn) {
      throw new Error("Browser owner is unavailable");
    }
    const command = (async () => {
      await config.requirePending(scope);
      if (frozen) throw new Error("Browser owner is unavailable");
      assertPage();
      return action();
    })();
    inFlight = command;
    try { return await command; }
    finally { inFlight = undefined; }
  }

  return {
    /** Call after Save consent and await before reading the live form. */
    async freeze(): Promise<void> {
      frozen = true;
      await inFlight?.catch(() => {});
    },
    screen(expected: SiteBrowserRelayScope): Promise<Uint8Array> {
      return run(expected, async () => {
        const image = await page.screenshot({ type: "jpeg", quality: 65, timeout: 4000 });
        await config.requirePending(scope);
        assertPage();
        if (frozen) throw new Error("Browser owner is unavailable");
        return image;
      });
    },
    input(expected: SiteBrowserRelayScope, raw: unknown): Promise<void> {
      const command = siteBrowserInput.parse(raw);
      return run(expected, async () => {
        if (command.kind === "key") { await page.keyboard.press(command.key); return; }
        if (command.kind === "text") { await page.keyboard.insertText(command.text); return; }
        const viewport = page.viewportSize();
        if (!viewport || command.x >= viewport.width || command.y >= viewport.height) {
          throw new Error("Browser input is outside the viewport");
        }
        if (command.kind === "click") await page.mouse.click(command.x, command.y);
        else {
          await page.mouse.move(command.x, command.y);
          await page.mouse.wheel(0, command.deltaY);
        }
      });
    },
  };
}

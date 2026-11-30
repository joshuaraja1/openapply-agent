import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("signed-in dashboard shell", () => {
  it("navigates only enabled sections and remains usable on mobile", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const html = (await readFile("cloud/staging-login/index.html", "utf8"))
        .replace('<script type="module" src="/login.js"></script>', "");
      const source = await readFile("cloud/staging-login/dashboard-shell.js", "utf8");
      await page.setContent(html);
      await page.addStyleTag({ path: "cloud/staging-login/style.css" });
      await page.evaluate(() => {
        document.querySelector<HTMLElement>("#candidate-setup")!.hidden = false;
        document.querySelector<HTMLElement>("#application-board")!.hidden = false;
      });
      await page.addScriptTag({ type: "module", content: `${source}\nattachDashboardShell();` });
      await page.locator("#workspace").waitFor({ state: "visible" });
      expect(await page.locator("#welcome").isHidden()).toBe(true);
      expect(await page.locator("#workspace-nav a").allTextContents())
        .toEqual(["Profile", "Applications"]);
      await page.getByRole("link", { name: "Applications" }).click();
      expect(await page.locator("#candidate-setup").isVisible()).toBe(true);
      expect(await page.locator("#workspace-nav a[aria-current=location]").textContent())
        .toBe("Applications");
      await page.evaluate(() => {
        document.querySelector<HTMLElement>("#job-matches")!.hidden = false;
      });
      await page.getByRole("link", { name: "Job matches" }).waitFor();
      await page.evaluate(() => {
        document.querySelector<HTMLElement>("#application-board")!.hidden = true;
      });
      await page.getByRole("link", { name: "Applications" }).waitFor({ state: "detached" });
      expect(await page.locator("#workspace-nav a[aria-current=location]").count()).toBe(1);
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.locator("#workspace-nav").isVisible()).toBe(true);
    } finally { await browser.close(); }
  });
});

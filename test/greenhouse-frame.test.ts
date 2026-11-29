import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentBrowser } from "../src/browser/actions.js";
import { isExactGreenhouseEmbed } from "../src/browser/greenhouse-frame.js";

const employer = "https://careers.example.test/jobs/5197131007";
const frameUrl = "https://job-boards.greenhouse.io/embed/job_app?for=esri&token=5197131007";
const expected = { boardToken: "esri", requisitionId: "5197131007" };

describe("exact Greenhouse frame identity", () => {
  it("accepts only the bound board, requisition, and HTTPS embed path", () => {
    expect(isExactGreenhouseEmbed(`${frameUrl}&gh_src=employer`, expected)).toBe(true);
    for (const url of [
      frameUrl.replace("for=esri", "for=other"),
      frameUrl.replace("token=5197131007", "token=9999999999"),
      `${frameUrl}&token=5197131007`,
      frameUrl.replace("https:", "http:"),
      frameUrl.replace("job-boards.greenhouse.io", "job-boards.greenhouse.io.evil.test"),
      frameUrl.replace("/embed/job_app", "/embed/other"),
      `${frameUrl}#other`,
    ]) expect(isExactGreenhouseEmbed(url, expected)).toBe(false);
  });
});

async function browserFixture(iframes: string, arm = true) {
  const root = await mkdtemp(join(tmpdir(), "openapply-greenhouse-frame-"));
  let posts = 0;
  let lateGets = 0;
  const context = await chromium.launchPersistentContext(join(root, "profile"), {
    headless: true, serviceWorkers: "block",
  });
  await context.route("https://careers.example.test/**", route => route.fulfill({
    contentType: "text/html", body: `<h1>Software Engineer</h1>
      <label>Untrusted parent field<input name="parent"></label>${iframes}`,
  }));
  await context.route("https://job-boards.greenhouse.io/**", route => {
    if (route.request().method() === "POST") posts++;
    if (new URL(route.request().url()).searchParams.has("option")) lateGets++;
    return route.fulfill({
      contentType: "text/html", body: `<form><label>Email<input name="email" required></label>
        <button type="button" onclick="fetch('/embed/job_app?for=esri&token=5197131007',
          {method:'POST'}).catch(()=>{}).finally(()=>window.postSettled=true)">Next</button>
        <button type="button" onclick="fetch('/embed/job_app?option=1')
          .catch(()=>{}).finally(()=>window.getSettled=true)">Fetch option</button>
        <button type="submit">Submit Application</button></form>`,
    });
  });
  const browser = new AgentBrowser(context,
    new Set(["careers.example.test", "job-boards.greenhouse.io"]));
  if (arm) await browser.armReadOnlyFrameActions();
  await browser.navigate(employer);
  const page = context.pages().at(-1)!;
  return { browser, page, context, posts: () => posts, lateGets: () => lateGets,
    close: async () => {
    await context.close(); await rm(root, { recursive: true, force: true });
  } };
}

describe.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")("verified Greenhouse frame controls", () => {
  it("requires the read-only fence to be armed before selecting a frame", async () => {
    const f = await browserFixture(`<iframe src="${frameUrl}"></iframe>`, false);
    try {
      await expect(f.browser.selectVerifiedGreenhouseFrame(expected))
        .rejects.toThrow("fence was not armed");
      await expect(f.browser.armReadOnlyFrameActions())
        .rejects.toThrow("before navigation");
    } finally { await f.close(); }
  }, 30_000);

  it("reads and fills only the verified frame while refusing final submission", async () => {
    const f = await browserFixture(`<iframe src="${frameUrl}"></iframe>`);
    try {
      await f.page.waitForLoadState("networkidle");
      const snapshot = await f.browser.selectVerifiedGreenhouseFrame(expected);
      expect(snapshot.url).toBe(frameUrl);
      expect(snapshot.controls.some(control => control.name === "Email")).toBe(true);
      expect(snapshot.controls.some(control => control.name === "Untrusted parent field")).toBe(false);
      const email = snapshot.controls.find(control => control.name === "Email")!;
      await f.browser.act(email.ref, "fill", "tester@example.invalid");
      expect(await f.page.frame({ url: frameUrl })!.locator("input").inputValue())
        .toBe("tester@example.invalid");
      const refreshed = await f.browser.snapshot();
      const submit = refreshed.controls.find(control => control.type === "submit")!;
      await expect(f.browser.act(submit.ref, "click")).rejects.toThrow("Submission requires");
      await expect(f.browser.prepareFinalClick(submit.ref)).rejects.toThrow("reviewed adapter");
      await expect(f.browser.submit(submit.ref, "Application received"))
        .rejects.toThrow("reviewed adapter");
      await expect(f.browser.authenticate("tester@example.invalid", "password"))
        .rejects.toThrow("human review");
    } finally { await f.close(); }
  }, 30_000);

  it.each([
    ["wrong board", frameUrl.replace("for=esri", "for=other")],
    ["wrong requisition", frameUrl.replace("token=5197131007", "token=9999999999")],
    ["cross-host frame", "https://evil.example.test/embed/job_app?for=esri&token=5197131007"],
  ])("rejects a %s", async (_label, src) => {
    const f = await browserFixture(`<iframe src="${src}"></iframe>`);
    try {
      await f.page.waitForLoadState("networkidle");
      await expect(f.browser.selectVerifiedGreenhouseFrame(expected)).rejects.toThrow("missing or ambiguous");
    } finally { await f.close(); }
  }, 30_000);

  it("rejects duplicate and hidden-only verified frames", async () => {
    const duplicate = await browserFixture(`<iframe src="${frameUrl}"></iframe>
      <iframe src="${frameUrl}"></iframe>`);
    try {
      await duplicate.page.waitForLoadState("networkidle");
      await expect(duplicate.browser.selectVerifiedGreenhouseFrame(expected))
        .rejects.toThrow("missing or ambiguous");
    } finally { await duplicate.close(); }
    const hidden = await browserFixture(`<iframe hidden src="${frameUrl}"></iframe>`);
    try {
      await hidden.page.waitForLoadState("networkidle");
      await expect(hidden.browser.selectVerifiedGreenhouseFrame(expected))
        .rejects.toThrow("missing or ambiguous");
    } finally { await hidden.close(); }
    const transparent = await browserFixture(`<iframe style="opacity:0" src="${frameUrl}"></iframe>`);
    try {
      await transparent.page.waitForLoadState("networkidle");
      await expect(transparent.browser.selectVerifiedGreenhouseFrame(expected))
        .rejects.toThrow("missing or ambiguous");
    } finally { await transparent.close(); }
  }, 30_000);

  it("invalidates controls when the iframe or employer page changes", async () => {
    const f = await browserFixture(`<iframe src="${frameUrl}"></iframe>`);
    try {
      await f.page.waitForLoadState("networkidle");
      const snapshot = await f.browser.selectVerifiedGreenhouseFrame(expected);
      await f.page.locator("iframe").evaluate((element: HTMLIFrameElement) => {
        element.src = "https://job-boards.greenhouse.io/embed/job_app?for=esri&token=9999999999";
      });
      await expect(f.browser.act(snapshot.controls[0]!.ref, "fill", "wrong@example.invalid"))
        .rejects.toThrow("frame changed");
    } finally { await f.close(); }
    const parent = await browserFixture(`<iframe src="${frameUrl}"></iframe>`);
    try {
      await parent.page.waitForLoadState("networkidle");
      await parent.browser.selectVerifiedGreenhouseFrame(expected);
      await parent.page.evaluate(() => history.pushState(null, "", "/jobs/other"));
      await expect(parent.browser.snapshot()).rejects.toThrow("frame changed");
    } finally { await parent.close(); }
  }, 30_000);

  it("blocks a script POST triggered by a non-submit button", async () => {
    const f = await browserFixture(`<iframe src="${frameUrl}"></iframe>`);
    try {
      await f.page.waitForLoadState("networkidle");
      const snapshot = await f.browser.selectVerifiedGreenhouseFrame(expected);
      const next = snapshot.controls.find(control => control.name === "Next")!;
      await f.browser.act(next.ref, "click").catch(() => {});
      await f.page.frame({ url: frameUrl })!.waitForFunction(() =>
        (window as Window & { postSettled?: boolean }).postSettled === true);
      expect(f.posts()).toBe(0);
      await expect(f.browser.snapshot()).rejects.toThrow("network activity");
    } finally { await f.close(); }
  }, 30_000);

  it("blocks late GET requests from an otherwise verified frame", async () => {
    const f = await browserFixture(`<iframe src="${frameUrl}"></iframe>`);
    try {
      await f.page.waitForLoadState("networkidle");
      const snapshot = await f.browser.selectVerifiedGreenhouseFrame(expected);
      const option = snapshot.controls.find(control => control.name === "Fetch option")!;
      await f.browser.act(option.ref, "click").catch(() => {});
      await f.page.frame({ url: frameUrl })!.waitForFunction(() =>
        (window as Window & { getSettled?: boolean }).getSettled === true);
      expect(f.lateGets()).toBe(0);
      await expect(f.browser.snapshot()).rejects.toThrow("network activity");
    } finally { await f.close(); }
  }, 30_000);
});

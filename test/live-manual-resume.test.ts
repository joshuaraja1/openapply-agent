import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { AgentBrowser, type BrowserSnapshot } from "../src/browser/actions.js";
import { resnapshotLiveManualEdits } from "../src/browser/live-manual-resume.js";

const url = "https://boards.greenhouse.io/acme/jobs/123456";
const form = `<html><title>Exact job</title><body>
  <h1>Engineer at Acme</h1><form method="post" action="${url}">
  <label>Why this role?<input required name="why"></label>
  <button type="submit">Submit Application</button></form></body></html>`;
const reviewContext = { htmlName: "why", formAction: url, formMethod: "post", formTarget: "",
  submitAction: null, submitMethod: null, submitTarget: null, formEncoding: "application/x-www-form-urlencoded",
  formNoValidate: false, submitEncoding: null, submitNoValidate: null, optionValues: [], constraints: {} };

describe("live manual form resume", () => {
  it.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")(
    "preserves a person's DOM edit in the same browser without clicking Submit", async () => {
      const chromiumProcess = await chromium.launch({ headless: true });
      const context = await chromiumProcess.newContext({ serviceWorkers: "block" });
      let posts = 0;
      try {
        await context.route("**/*", async route => {
          if (route.request().method() !== "GET") { posts++; await route.abort(); return; }
          await route.fulfill({ status: 200, contentType: "text/html", body: form });
        });
        const browser = new AgentBrowser(context, new Set(["boards.greenhouse.io"]));
        await browser.armReadOnlyFrameActions();
        const checkpoint = await browser.navigate(url);
        await context.pages()[0]!.getByLabel("Why this role?").fill("I built relevant systems.");
        const resumed = await resnapshotLiveManualEdits(browser, checkpoint);
        expect(resumed.changes).toEqual([{
          name: "Why this role?", tag: "input", type: null,
          before: "", after: "I built relevant systems.",
        }]);
        expect(resumed.snapshot.controls.find(control => control.name === "Why this role?")?.value)
          .toBe("I built relevant systems.");
        expect(posts).toBe(0);
        await context.pages()[0]!.evaluate(async () => {
          await fetch("/script-write", { method: "POST", body: "unexpected" }).catch(() => {});
        });
        await expect(resnapshotLiveManualEdits(browser, checkpoint))
          .rejects.toThrow("read-only network fence");
        expect(posts).toBe(0);
      } finally {
        await context.close();
        await chromiumProcess.close();
      }
    }, 15_000);

  it.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")(
    "rejects HTML name, form destination, hidden payload and option-value mutations without POST", async () => {
      const chromiumProcess = await chromium.launch({ headless: true });
      const context = await chromiumProcess.newContext({ serviceWorkers: "block" });
      let posts = 0;
      try {
        await context.route("**/*", async route => {
          if (route.request().method() !== "GET") { posts++; await route.abort(); return; }
          await route.fulfill({ status: 200, contentType: "text/html", body: form });
        });
        const browser = new AgentBrowser(context, new Set(["boards.greenhouse.io"]));
        await browser.armReadOnlyFrameActions();
        const checkpoint = await browser.navigate(url);
        const page = context.pages()[0]!;
        await page.getByLabel("Why this role?").fill("Approved text");
        for (const mutation of [
          () => page.locator("input[name=why]").evaluate(element => element.setAttribute("name", "ssn")),
          () => page.locator("form").evaluate(element => element.setAttribute("action", "https://evil.example/steal")),
          () => page.locator("form").evaluate(element => element.setAttribute("method", "get")),
          () => page.locator("button").evaluate(element => element.setAttribute("formtarget", "_blank")),
          () => page.locator("form").evaluate(element => {
            const hidden = document.createElement("input"); hidden.type = "hidden";
            hidden.name = "destination"; hidden.value = "changed"; element.append(hidden);
          }),
          () => page.locator("input").first().evaluate(element => element.setAttribute("pattern", ".*")),
        ]) {
          await mutation();
          await expect(resnapshotLiveManualEdits(browser, checkpoint)).rejects.toThrow();
          await page.reload();
          await page.getByLabel("Why this role?").fill("Approved text");
        }
        await page.locator("form").evaluate(element => {
          const select = document.createElement("select"); select.name = "source";
          select.innerHTML = '<option value="safe">Source</option>';
          element.append(select);
        });
        const selectCheckpoint = await browser.snapshot();
        await page.locator("select option").evaluate(element => element.setAttribute("value", "unsafe"));
        await expect(resnapshotLiveManualEdits(browser, selectCheckpoint)).rejects.toThrow();
        expect(posts).toBe(0);
      } finally {
        await context.close(); await chromiumProcess.close();
      }
    }, 20_000);

  it("refuses a changed question, page, or ambiguous control", async () => {
    const checkpoint: BrowserSnapshot = { url, title: "Exact job", visibleText: "Question", formManifestHash: "same",
      controls: [{ ref: "1:0", tag: "input", role: null, name: "Why this role?", type: null,
        value: "", required: true, options: [], reviewContext }] };
    const browser = (snapshot: BrowserSnapshot) => ({ snapshot: async () => snapshot,
      assertReadOnlyManualReview: () => {} });
    await expect(resnapshotLiveManualEdits(browser({ ...checkpoint, url: `${url}/other` }), checkpoint))
      .rejects.toThrow("changed");
    await expect(resnapshotLiveManualEdits(browser({ ...checkpoint, visibleText: "New question" }), checkpoint))
      .rejects.toThrow("changed");
    await expect(resnapshotLiveManualEdits(browser({ ...checkpoint, controls: [
      { ...checkpoint.controls[0]!, name: "Different question" },
    ] }), checkpoint)).rejects.toThrow("controls changed");
    await expect(resnapshotLiveManualEdits(browser({ ...checkpoint, controls: [
      { ...checkpoint.controls[0]!, ref: "2:0", value: "answer" },
      { ...checkpoint.controls[0]!, ref: "2:1", value: "answer" },
    ] }), { ...checkpoint, controls: [checkpoint.controls[0]!, checkpoint.controls[0]!] }))
      .rejects.toThrow("ambiguous");
  });

  it("refuses controls whose checked or file state is not represented by a snapshot", async () => {
    const checkpoint: BrowserSnapshot = { url, title: "Exact job", visibleText: "Question", formManifestHash: "same",
      controls: [{ ref: "1:0", tag: "input", role: null, name: "Consent", type: "checkbox",
        value: "on", required: true, options: [], reviewContext }] };
    await expect(resnapshotLiveManualEdits({ snapshot: async () => checkpoint,
      assertReadOnlyManualReview: () => {} }, checkpoint))
      .rejects.toThrow("fresh approval");
  });
});

import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { AgentBrowser, type BrowserSnapshot } from "../src/browser/actions.js";
import { resnapshotLiveManualEdits } from "../src/browser/live-manual-resume.js";

const url = "https://boards.greenhouse.io/acme/jobs/123456";
const form = `<html><title>Exact job</title><body>
  <h1>Engineer at Acme</h1><form method="post" action="${url}">
  <label>Why this role?<input required name="why"></label>
  <button type="submit">Submit Application</button></form></body></html>`;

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
      } finally {
        await context.close();
        await chromiumProcess.close();
      }
    }, 15_000);

  it("refuses a changed question, page, or ambiguous control", async () => {
    const checkpoint: BrowserSnapshot = { url, title: "Exact job", visibleText: "Question",
      controls: [{ ref: "1:0", tag: "input", role: null, name: "Why this role?", type: null,
        value: "", required: true, options: [] }] };
    const browser = (snapshot: BrowserSnapshot) => ({ snapshot: async () => snapshot });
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
    const checkpoint: BrowserSnapshot = { url, title: "Exact job", visibleText: "Question",
      controls: [{ ref: "1:0", tag: "input", role: null, name: "Consent", type: "checkbox",
        value: "on", required: true, options: [] }] };
    await expect(resnapshotLiveManualEdits({ snapshot: async () => checkpoint }, checkpoint))
      .rejects.toThrow("fresh approval");
  });
});

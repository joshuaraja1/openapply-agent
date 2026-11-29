import { describe, expect, it } from "vitest";
import { chromium, type Frame } from "playwright";
import { snapshotGreenhouseQuestions } from "../src/browser/greenhouse-question-snapshot.js";

const embedUrl = "https://job-boards.greenhouse.io/embed/job_app?for=acme&token=12345";
const postUrl = "https://job-boards.greenhouse.io/acme/jobs/12345/apply";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "12345" };

it("rejects a different embed before reading any DOM", async () => {
  const frame = { url: () => embedUrl.replace("12345", "99999"),
    evaluate: () => { throw new Error("DOM should not be read"); } } as unknown as Frame;
  await expect(snapshotGreenhouseQuestions(frame, { job, embedUrl, postUrl }))
    .rejects.toThrow("Exact Greenhouse embed");
});

const form = (question = "Are you authorized to work?", extra = "") => `
  <form method="post" action="${postUrl}">
    <input type="hidden" name="authenticity_token" value="secret-token">
    <label for="first_name">First name</label><input id="first_name" name="first_name" required>
    <fieldset><legend>${question}</legend>
      <label><input type="radio" id="auth_yes" name="work_auth" value="yes" required>Yes</label>
      <label><input type="radio" id="auth_no" name="work_auth" value="no">No</label>
    </fieldset>
    <label for="location">Preferred location</label>
    <select id="location" name="location"><option value="">Choose</option>
      <option value="ny">New York</option><option value="sf">San Francisco</option></select>
    <label for="resume">Résumé</label><input id="resume" type="file" name="resume" required>
    ${extra}<button type="submit">Apply</button>
  </form>`;

async function fixture(html: string) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.route("https://job-boards.greenhouse.io/**", route => route.fulfill({
    contentType: "text/html", body: html,
  }));
  await page.goto(embedUrl);
  return { frame: page.mainFrame(), page, close: () => browser.close() };
}

describe.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")(
  "read-only Greenhouse question snapshot", () => {
    it("captures exact field identities without applicant values or token values", async () => {
      const f = await fixture(form());
      try {
        await f.page.locator("#first_name").fill("Private Applicant Name");
        const first = await snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl });
        const second = await snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl });
        expect(first).toEqual(second);
        expect(first.questions.map(item => item.name)).toEqual([
          "first_name", "work_auth", "location", "resume",
        ]);
        expect(first.questions[1]).toMatchObject({ kind: "radio", required: true,
          question: "Are you authorized to work?", choices: [
            { id: "auth_yes", label: "Yes", value: "yes" },
            { id: "auth_no", label: "No", value: "no" },
          ] });
        expect(JSON.stringify(first)).not.toContain("Private Applicant Name");
        expect(JSON.stringify(first)).not.toContain("secret-token");
        expect(first.formFingerprint).toMatch(/^[a-f0-9]{64}$/);
        expect(first.questions.every(item => /^[a-f0-9]{64}$/.test(item.fingerprint))).toBe(true);
      } finally { await f.close(); }
    }, 30_000);

    it("changes fingerprints when question wording or options change", async () => {
      const f = await fixture(form());
      try {
        const original = await snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl });
        await f.page.locator("legend").evaluate(element => {
          element.textContent = "Will you need visa sponsorship?";
        });
        const changed = await snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl });
        expect(changed.formFingerprint).not.toBe(original.formFingerprint);
        expect(changed.questions[1]!.fingerprint).not.toBe(original.questions[1]!.fingerprint);
        await f.page.locator("#location option[value=sf]").evaluate(element => {
          element.textContent = "Remote";
        });
        const optionsChanged = await snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl });
        expect(optionsChanged.formFingerprint).not.toBe(changed.formFingerprint);
      } finally { await f.close(); }
    }, 30_000);

    it("rejects duplicate fields and changed form action", async () => {
      const f = await fixture(form());
      try {
        await f.page.locator("form").evaluate(element => {
          const duplicate = document.createElement("input");
          duplicate.name = "first_name";
          duplicate.id = "another_name";
          duplicate.setAttribute("aria-label", "Another name");
          element.appendChild(duplicate);
        });
        await expect(snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl }))
          .rejects.toThrow("duplicated");
        await f.page.locator("#another_name").evaluate(element => element.remove());
        await f.page.locator("form").evaluate(element => {
          element.setAttribute("action", "https://job-boards.greenhouse.io/acme/jobs/99999/apply");
        });
        await expect(snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl }))
          .rejects.toThrow("form action changed");
      } finally { await f.close(); }
    }, 30_000);

    it("rejects ambiguous radio choices and hidden duplicate IDs", async () => {
      const f = await fixture(form());
      try {
        await f.page.locator("#auth_no").evaluate(element => {
          (element as HTMLInputElement).value = "yes";
        });
        await expect(snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl }))
          .rejects.toThrow("duplicated");
        await f.page.locator("#auth_no").evaluate(element => {
          (element as HTMLInputElement).value = "no";
        });
        await f.page.locator("input[type=hidden]").evaluate(element => {
          element.id = "first_name";
        });
        await expect(snapshotGreenhouseQuestions(f.frame, { job, embedUrl, postUrl }))
          .rejects.toThrow("ID is duplicated");
      } finally { await f.close(); }
    }, 30_000);
  });

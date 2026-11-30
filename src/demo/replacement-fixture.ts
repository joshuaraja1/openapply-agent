import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { startFixtureAtsServer, FixtureBrowserAdapter } from "./fixture-browser.js";
import { fictionalProfile, renderFictionalResume } from "./fictional-profile.js";
import { LocalDemoWorkflow } from "./local-workflow.js";

/** A disposable shared directory carries the fictional journal and PDF
 * between task invocations. Employer traffic stays on task-local loopback. */
export async function runReplacementFixture(directory: string, phase: "park" | "resume") {
  if (!isAbsolute(directory) || !(await lstat(directory)).isDirectory()) {
    throw new Error("A real shared fixture directory is required");
  }
  const path = join(directory, "replacement.sqlite");
  const resumePath = join(directory, "fictional-resume.pdf");
  const userId = "fictional-user";
  const id = "replacement-a";
  const jobId = "fixture-a";
  const applicant = { name: fictionalProfile.name, email: fictionalProfile.email };
  const sessionPath = join(directory, "fictional-browser-session.json");
  const workflow = new LocalDemoWorkflow(path, "DELETE");
  const server = await startFixtureAtsServer();
  const chromiumProcess = await chromium.launch({ headless: true });
  const context = await chromiumProcess.newContext({ serviceWorkers: "block" });
  const browser = new FixtureBrowserAdapter(server.baseUrl, { context });
  const cookieName = "openapply-fictional-replacement";
  let sessionMarker: string;
  let unsavedEditRestored = false;
  try {
    if (phase === "park") {
      if (workflow.list().length) throw new Error("Fixture journal must start empty");
      sessionMarker = randomUUID();
      await context.addCookies([{ name: cookieName, value: sessionMarker, url: server.baseUrl }]);
      await renderFictionalResume(fictionalProfile, jobId, ["course-project"], resumePath);
      workflow.enqueue(userId, { id, jobId, applicant, resumePath });
    } else {
      const parked = workflow.get(id);
      if (workflow.list().length !== 1 || !parked || parked.userId !== userId
        || parked.jobId !== jobId || parked.resumePath !== resumePath
        || parked.applicant.name !== applicant.name || parked.applicant.email !== applicant.email
        || parked.stage !== "WAITING_HUMAN" || !parked.interventionId || parked.attemptId
        || parked.checkpoint?.jobId !== jobId) {
        throw new Error("Exact fictional checkpoint is unavailable");
      }
      const savedSession = JSON.parse(await readFile(sessionPath, "utf8"));
      if (savedSession.applicationId !== id || savedSession.interventionId !== parked.interventionId
        || typeof savedSession.unsavedEdit !== "string"
        || !/^Fictional note [a-f0-9-]{36}$/.test(savedSession.unsavedEdit)
        || typeof savedSession.marker !== "string"
        || !/^[a-f0-9-]{36}$/.test(savedSession.marker)) {
        throw new Error("Fictional browser checkpoint does not match the intervention");
      }
      sessionMarker = savedSession.marker;
      await context.addCookies([{ name: cookieName, value: sessionMarker, url: server.baseUrl }]);
      // The fixture employer is loopback and recreated per task. Recreate its
      // draft, then simulate the help event against the saved intervention.
      const recreated = await browser.prepare(parked);
      if (recreated.kind !== "waiting-human"
        || recreated.checkpoint.resumeSha256 !== parked.checkpoint.resumeSha256) {
        throw new Error("Recreated fixture draft differs from saved progress");
      }
      const page = await browser.manualChallengePage(parked);
      const restored = await page.evaluate(name =>
        document.cookie.split("; ").find(cookie => cookie.startsWith(name + "=")), cookieName);
      if (restored !== `${cookieName}=${sessionMarker}`) {
        throw new Error("Replacement Chromium did not restore the fixture session");
      }
      const note = page.getByRole("textbox", { name: "Fictional draft note" });
      if ((await note.inputValue()) !== "") throw new Error("Replacement form is not a fresh draft");
      await note.fill(savedSession.unsavedEdit);
      unsavedEditRestored = await note.inputValue() === savedSession.unsavedEdit;
      if (!unsavedEditRestored) throw new Error("Replacement lost the unsaved edit");
      await page.getByRole("button", { name: "I completed the simulated challenge" }).click();
      await page.locator("#challenge").waitFor({ state: "detached" });
      workflow.resumeHuman(id, parked.interventionId, `fixture-help-${parked.interventionId}`);
    }
    const owner = `replacement-${phase}`;
    const claimed = workflow.claimNext(owner);
    if (!claimed || claimed.id !== id) throw new Error("Exact fictional run was not claimable");
    const prepared = await workflow.prepareClaimed(id, owner, claimed.leaseEpoch, browser);
    if (phase === "park") {
      if (prepared.stage !== "WAITING_HUMAN" || server.submissionRequests.size !== 0) {
        throw new Error("First task must park without submitting");
      }
      const captured = (await context.cookies(server.baseUrl)).find(cookie => cookie.name === cookieName);
      if (!captured || captured.value !== sessionMarker || !prepared.interventionId) {
        throw new Error("Fictional browser checkpoint was not captured");
      }
      const page = await browser.manualChallengePage(prepared);
      const note = page.getByRole("textbox", { name: "Fictional draft note" });
      const expected = `Fictional note ${randomUUID()}`;
      await note.fill(expected);
      const unsavedEdit = await note.inputValue();
      if (unsavedEdit !== expected) throw new Error("The first browser did not capture the edit");
      await writeFile(sessionPath, JSON.stringify({ applicationId: id, unsavedEdit,
        interventionId: prepared.interventionId, marker: captured.value }), { flag: "wx", mode: 0o600 });
      return { phase, id, stage: prepared.stage, browserSessionSaved: true, unsavedEditSaved: true };
    }
    const result = await workflow.submitReady(id, owner, claimed.leaseEpoch, browser);
    if (result.stage !== "SUBMITTED" || result.receipt?.jobId !== jobId
      || server.submissionRequests.get(id) !== 1) {
      throw new Error("Replacement task did not produce exactly one fictional receipt");
    }
    return { phase, id, stage: result.stage, receipt: result.receipt.receiptId, submissionRequests: 1, browserSessionRestored: true, unsavedEditRestored };
  } finally {
    try { await browser.close(); await chromiumProcess.close(); }
    finally {
      try { await server.close(); }
      finally { workflow.close(); }
    }
  }
}

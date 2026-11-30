import { lstat } from "node:fs/promises";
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
  const workflow = new LocalDemoWorkflow(path, "DELETE");
  const server = await startFixtureAtsServer();
  const browser = new FixtureBrowserAdapter(server.baseUrl);
  try {
    if (phase === "park") {
      if (workflow.list().length) throw new Error("Fixture journal must start empty");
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
      // The fixture employer is loopback and recreated per task. Recreate its
      // draft, then simulate the help event against the saved intervention.
      const recreated = await browser.prepare(parked);
      if (recreated.kind !== "waiting-human"
        || recreated.checkpoint.resumeSha256 !== parked.checkpoint.resumeSha256) {
        throw new Error("Recreated fixture draft differs from saved progress");
      }
      const page = await browser.manualChallengePage(parked);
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
      return { phase, id, stage: prepared.stage };
    }
    const result = await workflow.submitReady(id, owner, claimed.leaseEpoch, browser);
    if (result.stage !== "SUBMITTED" || result.receipt?.jobId !== jobId
      || server.submissionRequests.get(id) !== 1) {
      throw new Error("Replacement task did not produce exactly one fictional receipt");
    }
    return { phase, id, stage: result.stage, receipt: result.receipt.receiptId, submissionRequests: 1 };
  } finally {
    try { await browser.close(); }
    finally {
      try { await server.close(); }
      finally { workflow.close(); }
    }
  }
}

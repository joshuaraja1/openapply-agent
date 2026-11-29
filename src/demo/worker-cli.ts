import { FixtureBrowserAdapter } from "./fixture-browser.js";
import { LocalDemoWorkflow } from "./local-workflow.js";

const [databasePath, fixtureUrl, command, applicationId, interventionId] = process.argv.slice(2);
if (!databasePath || !fixtureUrl || !command) throw new Error("Expected database, fixture URL, command");
const workflow = new LocalDemoWorkflow(databasePath);
const adapter = new FixtureBrowserAdapter(fixtureUrl);
try {
  if (command === "run-one") {
    for (const record of workflow.list()) {
      if (record.stage !== "SUBMITTING" && record.stage !== "SUBMISSION_UNKNOWN") continue;
      try { await workflow.reconcile(record.id, adapter); }
      catch { /* Keep the uncertain state; never retry Submit because lookup failed. */ }
    }
    const claimed = workflow.claimNext(`fixture-worker-${process.pid}`);
    if (claimed) {
      const prepared = claimed.stage === "PREPARING"
        ? await workflow.prepareClaimed(claimed.id, claimed.leaseOwner!, claimed.leaseEpoch, adapter)
        : claimed;
      if (prepared.stage === "READY_TO_SUBMIT") {
        await workflow.submitReady(prepared.id, claimed.leaseOwner!, claimed.leaseEpoch, adapter);
      }
    }
  } else if (command === "resume") {
    if (!applicationId || !interventionId) throw new Error("Resume requires application and intervention IDs");
    workflow.resumeHuman(applicationId, interventionId, `fixture-handoff-${interventionId}`);
  } else if (command === "reconcile") {
    if (!applicationId) throw new Error("Reconcile requires application ID");
    await workflow.reconcile(applicationId, adapter);
  } else throw new Error("Unsupported demo worker command");
  process.stdout.write(JSON.stringify(workflow.list().map(record => ({
    id: record.id, jobId: record.jobId, stage: record.stage,
    receipt: record.receipt ?? null,
  }))));
} finally {
  await adapter.close();
  workflow.close();
}

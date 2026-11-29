import { FixtureBrowserAdapter } from "../../src/demo/fixture-browser.js";
import { LocalDemoWorkflow } from "../../src/demo/local-workflow.js";

const [databasePath, fixtureUrl, command, applicationId, interventionId] = process.argv.slice(2);
if (!databasePath || !fixtureUrl || !command) throw new Error("Expected database, fixture URL, and command");
const workflow = new LocalDemoWorkflow(databasePath);
const adapter = new FixtureBrowserAdapter(fixtureUrl);
try {
  if (command === "run-one") {
    const claimed = workflow.claimNext(`browser-worker-${process.pid}`);
    if (claimed) {
      const prepared = claimed.stage === "PREPARING"
        ? await workflow.prepareClaimed(claimed.id, claimed.leaseOwner!, claimed.leaseEpoch, adapter)
        : claimed;
      if (prepared.stage === "READY_TO_SUBMIT") {
        await workflow.submitReady(prepared.id, prepared.leaseOwner!, prepared.leaseEpoch, adapter);
      }
    }
  } else if (command === "resume") {
    if (!applicationId || !interventionId) throw new Error("Resume IDs required");
    workflow.resumeHuman(applicationId, interventionId, `manual-${applicationId}`);
  } else throw new Error(`Unknown command ${command}`);
  process.stdout.write(JSON.stringify(workflow.list().map(({ id, stage }) => ({ id, stage }))));
} finally { await adapter.close(); workflow.close(); }

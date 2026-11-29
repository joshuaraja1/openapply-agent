import { FixtureBrowserOwnerClient, RpcFixtureDriver } from "../../src/demo/browser-owner-rpc.js";
import { LocalDemoWorkflow } from "../../src/demo/local-workflow.js";

const [databasePath, ownerUrl, fixtureUrl, command] = process.argv.slice(2);
const token = process.env.OPENAPPLY_DEMO_OWNER_TOKEN;
if (!databasePath || !ownerUrl || !token || !fixtureUrl || !command)
  throw new Error("Missing fixture owner workflow arguments");
const workflow = new LocalDemoWorkflow(databasePath);
const driver = new RpcFixtureDriver(new FixtureBrowserOwnerClient(ownerUrl, token),
  "fictional-user", fixtureUrl);
try {
  if (command === "run-one") {
    const claimed = workflow.claimNext(`owner-worker-${process.pid}`);
    if (claimed) {
      const prepared = claimed.stage === "PREPARING"
        ? await workflow.prepareClaimed(claimed.id, claimed.leaseOwner!, claimed.leaseEpoch, driver)
        : claimed;
      if (prepared.stage === "READY_TO_SUBMIT")
        await workflow.submitReady(prepared.id, prepared.leaseOwner!, prepared.leaseEpoch, driver);
    }
  } else if (command === "reconcile") {
    const row = workflow.list().find(record => record.stage === "SUBMISSION_UNKNOWN");
    if (row) await workflow.reconcile(row.id, driver);
  } else throw new Error("Unknown fixture workflow command");
  process.stdout.write(JSON.stringify(workflow.list().map(row => ({ id: row.id, stage: row.stage,
    interventionId: row.interventionId ?? null, sessionId: row.checkpoint?.browserSessionId ?? null,
    receipt: row.receipt ?? null }))));
} finally { workflow.close(); }

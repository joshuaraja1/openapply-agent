import { LocalDemoWorkflow, type FixtureApplication, type FixtureDriver, type FixtureReceipt } from "../../src/demo/local-workflow.js";

const [databasePath, fixtureUrl, command, applicationId, interventionId, eventId] = process.argv.slice(2);
if (!databasePath || !fixtureUrl || !command) throw new Error("Expected database, fixture URL, and command");

const driver: FixtureDriver = {
  async prepare(application: FixtureApplication) {
    const response = await fetch(`${fixtureUrl}/state/${encodeURIComponent(application.jobId)}`);
    const state = await response.json() as { solved?: boolean };
    if (application.jobId === "fixture-a" && !state.solved) {
      return { kind: "waiting-human" as const, blocker: "Simulated CAPTCHA requires the applicant",
        checkpoint: { step: "challenge", document: application.resumePath } };
    }
    return { kind: "ready" as const, checkpoint: { step: "review", document: application.resumePath } };
  },
  async submit(application: FixtureApplication, attemptId: string): Promise<FixtureReceipt> {
    const response = await fetch(`${fixtureUrl}/submit`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ applicationId: application.id,
        jobId: application.jobId, attemptId }) });
    if (!response.ok) throw new Error(`Fixture submission failed ${response.status}`);
    return await response.json() as FixtureReceipt;
  },
  async findReceipt(application: FixtureApplication): Promise<FixtureReceipt | null> {
    const response = await fetch(`${fixtureUrl}/receipt/${encodeURIComponent(application.jobId)}`);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Receipt lookup failed ${response.status}`);
    return await response.json() as FixtureReceipt;
  },
};

const workflow = new LocalDemoWorkflow(databasePath);
try {
  if (command === "run-one" || command === "prepare-only") {
    const claimed = workflow.claimNext(`worker-${process.pid}`);
    if (claimed) {
      const prepared = claimed.stage === "PREPARING"
        ? await workflow.prepareClaimed(claimed.id, claimed.leaseOwner!, claimed.leaseEpoch, driver)
        : claimed;
      if (command === "run-one" && prepared.stage === "READY_TO_SUBMIT") {
        await workflow.submitReady(prepared.id, prepared.leaseOwner!, prepared.leaseEpoch, driver);
      }
    }
  } else if (command === "resume") {
    if (!applicationId || !interventionId || !eventId) throw new Error("Resume IDs required");
    workflow.resumeHuman(applicationId, interventionId, eventId);
  } else if (command === "reconcile") {
    if (!applicationId) throw new Error("Application ID required");
    await workflow.reconcile(applicationId, driver);
  } else throw new Error(`Unknown worker command ${command}`);
  process.stdout.write(JSON.stringify(workflow.list().map(({ id, stage }) => ({ id, stage }))));
} finally { workflow.close(); }

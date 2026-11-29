import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { StoredFakeVerificationMailbox, VerificationService }
  from "../auth/verification-service.js";
import { EncryptedApplicationStateStore } from "../storage/encrypted-state.js";
import { FixtureBrowserAdapter } from "./fixture-browser.js";
import { LocalDemoWorkflow } from "./local-workflow.js";

const [databasePath, fixtureUrl, keyPath] = process.argv.slice(2);
if (!databasePath || !fixtureUrl || !keyPath) throw new Error("Expected fixture database, URL, and local key path");
const key = await readFile(keyPath);
if (key.length !== 32) throw new Error("Invalid local fixture key");
const directory = dirname(databasePath);
const verification = new VerificationService(
  new StoredFakeVerificationMailbox(new EncryptedApplicationStateStore(
    join(directory, "fake-mailbox.enc.json"), key)),
  new EncryptedApplicationStateStore(join(directory, "verification-requests.enc.json"), key));
const workflow = new LocalDemoWorkflow(databasePath);
const browser = new FixtureBrowserAdapter(fixtureUrl);
try {
  const owner = `fixture-email-worker-${process.pid}`;
  const claimed = workflow.claimNext(owner);
  if (claimed) {
    const prepared = claimed.stage === "PREPARING"
      ? await workflow.prepareClaimed(claimed.id, owner, claimed.leaseEpoch, browser) : claimed;
    if (prepared.stage === "WAITING_EMAIL") await workflow.startEmail(prepared.id, verification, browser);
    if (prepared.stage === "READY_TO_SUBMIT")
      await workflow.submitReady(prepared.id, owner, claimed.leaseEpoch, browser);
  } else {
    for (const record of workflow.list()) {
      if (record.stage !== "WAITING_EMAIL") continue;
      await workflow.startEmail(record.id, verification, browser);
      const resumed = await workflow.resumeEmail(record.id, verification, browser, owner);
      if (resumed.stage === "READY_TO_SUBMIT" && resumed.leaseOwner === owner)
        await workflow.submitReady(resumed.id, owner, resumed.leaseEpoch, browser);
      break;
    }
  }
  process.stdout.write(JSON.stringify(workflow.list().map((record) => ({
    id: record.id, stage: record.stage, receipt: record.receipt ?? null,
  }))));
} finally {
  await browser.close();
  workflow.close();
}

/** Disposable staging drill for the unwired one-send paid-access revision fence.
 * Synthetic rows only; this script has no browser or employer network path. */
import { randomUUID } from "node:crypto";
import { DynamoDBClient, CreateTableCommand, DeleteTableCommand,
  waitUntilTableExists, waitUntilTableNotExists } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, DeleteCommand, GetCommand,
  TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { DynamoTrustedOneSendClaim } from "../src/cloud/trusted-one-send-claim.js";
import { DynamoCandidatePlanStatus } from "../src/hosted/aws-plan-status.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";

const region = "us-east-1";
const account = "205064803661";
const suffix = randomUUID().slice(0, 8);
const ledgerTable = `openapply-drill-ledger-${suffix}`;
const entitlementTable = `openapply-drill-entitlement-${suffix}`;
const client = new DynamoDBClient({ region });
const db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
const created: string[] = [];

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function createTable(name: string) {
  await client.send(new CreateTableCommand({ TableName: name,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" },
      { AttributeName: "sk", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" }] }));
  created.push(name);
  await waitUntilTableExists({ client, maxWaitTime: 120 }, { TableName: name });
}
async function put(table: string, item: Record<string, unknown>) {
  await db.send(new PutCommand({ TableName: table, Item: item }));
}
async function sendRowExists(candidatePk: string, runId: string) {
  return !!(await db.send(new GetCommand({ TableName: ledgerTable,
    Key: { pk: candidatePk, sk: `EMPLOYER_SEND#${runId}` },
    ConsistentRead: true }))).Item;
}

try {
  const identity = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
  assert(identity.Account === account, "This drill is restricted to OpenApply staging AWS");
  await createTable(ledgerTable);
  await createTable(entitlementTable);
  const now = Math.floor(Date.now() / 1000);
  const iso = (seconds: number) => new Date((now + seconds) * 1000).toISOString();
  const candidateId = randomUUID();
  const runId = randomUUID();
  const leadId = randomUUID();
  const leaseToken = randomUUID();
  const receiptArtifactId = randomUUID();
  const subjectId = `drill-${suffix}`;
  const candidatePk = `CANDIDATE#${candidateId}`;
  const subjectPk = `SUBJECT#${subjectId}`;
  const job = { provider: "greenhouse", employerId: "openapplydrill",
    requisitionId: "123456789" };
  const jobKey = officialJobKey(job);
  const postingUrl = `https://boards.greenhouse.io/${job.employerId}/jobs/${job.requisitionId}`;
  const postUrl = `${postingUrl}/apply`;
  const taskDefinitionArn = `arn:aws:ecs:${region}:${account}:task-definition/openapply-drill:1`;
  const reviewer = `arn:aws:iam::${account}:user/josh`;
  const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", status: "open", leadId,
    job, jobKey, canonicalUrl: postingUrl, sourceKey: `SOURCE#${"a".repeat(64)}`,
    verifiedAtEpoch: now - 60, expiresAt: now + 600,
    provenance: { kind: "official-ats-api", provider: "greenhouse",
      sourceUrl: "https://boards-api.greenhouse.io/v1/boards/openapplydrill/jobs?content=true",
      title: "Synthetic Engineer", company: "OpenApply Drill", location: "Remote",
      descriptionText: "Synthetic test only", sourcePublishedAt: null } };
  const fingerprint = officialLeadReviewFingerprint(lead);
  const selected = { kind: "semester" as const, subjectId,
    checkoutSessionId: `cs_drill_${suffix}`, paymentIntentId: `pi_drill${suffix}`,
    startsAt: iso(-3600), endsAt: iso(3600), revokedAt: null };
  const selectedSk = `ENTITLEMENT#semester#${selected.checkoutSessionId}`;
  const revisionA = randomUUID();
  const revisionB = randomUUID();
  const revisionC = randomUUID();
  const binding = { candidateId, runId, subjectId, leaseToken, receiptArtifactId,
    leadId, job, postUrl, reviewedLeadFingerprint: fingerprint,
    leadVerifiedAtEpoch: lead.verifiedAtEpoch, consentVersion: 1,
    taskDefinitionArn, permitApprovedBy: reviewer, formActionApprovedBy: reviewer,
    permitReviewedPostingUrl: postingUrl, permitApprovedAtEpoch: now - 50,
    formActionReviewedAtEpoch: now - 20,
    entitlement: { pk: subjectPk, sk: selectedSk, record: selected },
    entitlementRevision: revisionA };
  const rows: Record<string, unknown>[] = [
    { pk: candidatePk, sk: `RUN#${runId}`, candidateId, runId, subjectId,
      jobKey, leadId, consentVersion: 1 },
    { pk: candidatePk, sk: `TASK#${runId}`, candidateId, runId,
      state: "started", realSubmission: true, taskDefinitionArn },
    { pk: candidatePk, sk: `DISPATCH#${runId}`, candidateId, runId, state: "launched" },
    { pk: candidatePk, sk: `CONSENT#${runId}`, runId, version: 1, state: "granted" },
    { pk: candidatePk, sk: "LEASE", ownerToken: leaseToken, runId, expiresAt: now + 300 },
    { pk: candidatePk, sk: `REAL_SUBMISSION_PERMIT#${runId}`, candidateId, runId,
      jobKey, leadId, reviewedPostingUrl: postingUrl,
      reviewedLeadFingerprint: fingerprint, consentVersion: 1,
      taskDefinitionArn, approvedBy: reviewer, approvedAtEpoch: now - 50,
      state: "approved", expiresAtEpoch: now + 300 },
    { pk: candidatePk, sk: `REVIEWED_FORM_ACTION#${runId}`, candidateId, runId,
      jobKey, leadId, postUrl, reviewedLeadFingerprint: fingerprint,
      consentVersion: 1, taskDefinitionArn, ownerToken: leaseToken,
      approvedBy: reviewer, reviewedAtEpoch: now - 20,
      state: "reviewed", expiresAtEpoch: now + 300 },
    lead,
    { pk: candidatePk, sk: jobKey, state: "submit_intent", runId,
      ownerToken: leaseToken, consentVersion: 1, receiptArtifactId },
  ];
  for (const row of rows) await put(ledgerTable, row);
  await put(entitlementTable, { pk: subjectPk, sk: selectedSk, record: selected });
  const claim = new DynamoTrustedOneSendClaim(db, ledgerTable, entitlementTable);
  const reader = new DynamoCandidatePlanStatus(db, entitlementTable);

  // Legacy paid rows without the revision cannot authorize capture.
  assert(await reader.loadStablePaidRows(subjectId) === null,
    "Missing revision was accepted by the reader");
  assert(await claim.claimOneSend(binding) === false,
    "Missing revision was accepted by the claim");
  assert(!(await sendRowExists(candidatePk, runId)), "Missing revision created a send claim");

  await put(entitlementTable, { pk: subjectPk, sk: "ACCESS_STATE", revision: revisionA });
  assert((await reader.loadStablePaidRows(subjectId))?.revision === revisionA,
    "Stable paid revision was not read");

  // Change a *different* paid row and the subject revision atomically, leaving
  // the originally selected entitlement byte-for-byte unchanged.
  const other = { ...selected, checkoutSessionId: `cs_other_${suffix}`,
    paymentIntentId: `pi_other${suffix}`, endsAt: iso(1800) };
  const otherSk = `ENTITLEMENT#semester#${other.checkoutSessionId}`;
  await db.send(new TransactWriteCommand({ TransactItems: [
    { Put: { TableName: entitlementTable,
      Item: { pk: subjectPk, sk: otherSk, record: other } } },
    { Put: { TableName: entitlementTable,
      Item: { pk: subjectPk, sk: "ACCESS_STATE", revision: revisionB } } },
  ] }));
  assert(await claim.claimOneSend(binding) === false,
    "Changed other paid row was accepted under stale revision");
  assert(!(await sendRowExists(candidatePk, runId)), "Stale revision created a send claim");

  await db.send(new TransactWriteCommand({ TransactItems: [
    { Delete: { TableName: entitlementTable, Key: { pk: subjectPk, sk: otherSk } } },
    { Put: { TableName: entitlementTable,
      Item: { pk: subjectPk, sk: "ACCESS_STATE", revision: revisionC } } },
  ] }));
  assert(await claim.claimOneSend({ ...binding, entitlementRevision: revisionC }) === true,
    "Unchanged eligible paid row did not permit one claim");
  assert(await claim.claimOneSend({ ...binding, entitlementRevision: revisionC }) === false,
    "A duplicate claim was accepted");
  assert(await sendRowExists(candidatePk, runId), "The sole send claim was not saved");
  process.stdout.write(JSON.stringify({ account, region,
    results: ["legacy-version-denied", "different-row-change-denied",
      "unchanged-paid-one-claim", "duplicate-denied"], employerRequests: 0 }) + "\n");
} finally {
  for (const name of created.reverse()) {
    try {
      await client.send(new DeleteTableCommand({ TableName: name }));
      await waitUntilTableNotExists({ client, maxWaitTime: 120 }, { TableName: name });
    } catch (error) {
      process.stderr.write(`Cleanup failed for ${name}: ${String(error)}\n`);
      process.exitCode = 1;
    }
  }
  client.destroy();
}

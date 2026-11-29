import { describe, expect, it, vi } from "vitest";
import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { DynamoTrustedEmployerBinding } from "../src/cloud/trusted-employer-binding.js";
import { handlePrivateGreenhousePost, type PrivatePostEvent }
  from "../src/cloud/trusted-greenhouse-post-http.js";
import type { TrustedEmployerPostPorts } from "../src/cloud/trusted-employer-post.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const receiptArtifactId = "00000000-0000-4000-8000-000000000005";
const formArtifactId = "00000000-0000-4000-8000-000000000007";
const formSha256 = "b".repeat(64);
const nowEpoch = 1_800_000_000;
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
const taskInstanceArn = "arn:aws:ecs:us-east-1:123456789012:task/browser-cluster/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const reviewer = "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh";
const job = { provider: "greenhouse" as const, employerId: "acme", requisitionId: "123456" };
const jobKey = officialJobKey(job);
const pk = `CANDIDATE#${candidateId}`;
const canonicalUrl = "https://boards.greenhouse.io/acme/jobs/123456";
const postUrl = `${canonicalUrl}/apply`;
const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", status: "open", leadId, job,
  jobKey, canonicalUrl, sourceKey: `SOURCE#${"a".repeat(64)}`, expiresAt: nowEpoch + 600,
  verifiedAtEpoch: nowEpoch - 60,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true",
    title: "Engineer", company: "Acme", location: "Remote",
    descriptionText: "Build services", sourcePublishedAt: null } };
const reviewedLeadFingerprint = officialLeadReviewFingerprint(lead);
const entitlement = { kind: "semester" as const, subjectId: "user-1",
  checkoutSessionId: "cs_fixture", paymentIntentId: "pi_fixture",
  startsAt: "2020-01-01T00:00:00Z",
  endsAt: "2099-01-01T00:00:00Z", revokedAt: null };
const revision = "00000000-0000-4000-8000-000000000006";

function fixture() {
  const rows = new Map<string, Record<string, unknown>>();
  const put = (row: Record<string, unknown>) => rows.set(`${row.pk}|${row.sk}`, row);
  put({ pk, sk: `RUN#${runId}`, candidateId, runId, subjectId: "user-1",
    consentVersion: 1, leadId, jobKey, job });
  put({ pk, sk: `TASK#${runId}`, candidateId, runId, state: "started",
    realSubmission: true, taskDefinitionArn: taskArn, taskArn: taskInstanceArn });
  put({ pk, sk: `CONSENT#${runId}`, runId, version: 1, state: "granted" });
  put({ pk, sk: "LEASE", ownerToken: leaseToken, runId, expiresAt: nowEpoch + 120 });
  put({ pk, sk: `REAL_SUBMISSION_PERMIT#${runId}`, candidateId, runId, state: "approved",
    jobKey, leadId, reviewedPostingUrl: canonicalUrl, reviewedLeadFingerprint,
    consentVersion: 1, taskDefinitionArn: taskArn, approvedBy: reviewer,
    approvedAtEpoch: nowEpoch - 60, expiresAtEpoch: nowEpoch + 600 });
  put(lead);
  put({ pk, sk: `REVIEWED_FORM_ACTION#${runId}`, state: "reviewed", candidateId, runId,
    ownerToken: leaseToken, jobKey, leadId, postUrl, reviewedLeadFingerprint,
    consentVersion: 1, taskDefinitionArn: taskArn, approvedBy: reviewer,
    reviewedAtEpoch: nowEpoch - 30, expiresAtEpoch: nowEpoch + 300 });
  put({ pk, sk: jobKey, state: "submit_intent", runId, ownerToken: leaseToken,
    consentVersion: 1, receiptArtifactId });
  put({ pk, sk: `APPROVED_FORM_MANIFEST#${runId}`, version: 1,
    artifactId: formArtifactId, sha256: formSha256, candidateId, runId,
    subjectId: "user-1", jobKey, leadId, receiptArtifactId, leaseToken,
    consentVersion: 1, postUrl });
  put({ pk: "SUBJECT#user-1", sk: "ACCESS_STATE", revision });
  let eligible = true;
  let includeFreeGrant = false;
  let entitlementSk = "ENTITLEMENT#semester#cs_fixture";
  let changeDuringQuery = false;
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof GetCommand) {
      expect(command.input.ConsistentRead).toBe(true);
      const key = command.input.Key as { pk: string; sk: string };
      return { Item: rows.get(`${key.pk}|${key.sk}`) };
    }
    if (command instanceof QueryCommand) {
      if (changeDuringQuery) put({ pk: "SUBJECT#user-1", sk: "ACCESS_STATE",
        revision: "00000000-0000-4000-8000-000000000007" });
      return { Items: eligible ? [{ pk: "SUBJECT#user-1",
        sk: entitlementSk, record: entitlement },
      ...(includeFreeGrant ? [{ pk: "SUBJECT#user-1", sk: "ENTITLEMENT#free-grant#beta",
        record: { kind: "free-grant", subjectId: "user-1", grantId: "beta",
          approvedBy: "admin", startsAt: "2020-01-01T00:00:00Z",
          endsAt: "2100-01-01T00:00:00Z", revokedAt: null } }] : [])] : [] };
    }
    throw new Error("Unexpected ledger mutation");
  });
  const reader = new DynamoTrustedEmployerBinding(
    { send } as unknown as DynamoDBDocumentClient, "openapply-staging-run-ledger",
    "openapply-staging-entitlements", taskArn, [reviewer], () => nowEpoch * 1000);
  const load = (callerTaskArn = taskInstanceArn) => reader.loadAuthorizedBinding(
    candidateId, runId, leaseToken, callerTaskArn);
  const patch = (rowPk: string, sk: string, values: Record<string, unknown>) => {
    const current = rows.get(`${rowPk}|${sk}`);
    if (!current) throw new Error("Fixture row missing");
    put({ ...current, ...values });
  };
  return { rows, put, patch, load, reader, send, revokeEntitlement: () => { eligible = false; },
    setEntitlementKey: (value: string) => { entitlementSk = value; },
    changeRevisionDuringQuery: () => { changeDuringQuery = true; },
    addFreeGrant: () => { includeFreeGrant = true; } };
}

describe("trusted employer POST binding", () => {
  it("passes the IAM-derived task instance through the private adapter to the concrete reader", async () => {
    const f = fixture();
    const db = { send: f.send } as unknown as DynamoDBDocumentClient;
    const taskId = "a".repeat(32);
    const event: PrivatePostEvent = { httpMethod: "POST",
      pathParameters: { candidateId, runId }, headers: { "content-type": "application/json" },
      isBase64Encoded: false,
      requestContext: { identity: { vpceId: "vpce-1234abcd",
        userArn: `arn:aws:sts::123456789012:assumed-role/openapply-reviewed-task/${taskId}` } },
      body: JSON.stringify({ leaseToken, url: postUrl,
        contentType: "application/x-www-form-urlencoded",
        bodyBase64: Buffer.from("first_name=Taylor").toString("base64") }) };
    const load = vi.spyOn(f.reader, "loadAuthorizedBinding");
    const sendOnce = vi.fn(async () => ({ status: 200, url: postUrl,
      body: Buffer.from("Application received for requisition 123456") }));
    const ports: TrustedEmployerPostPorts = {
      loadAuthorizedBinding: load.bind(f.reader),
      loadApprovedFormManifest: vi.fn(async () => ({ candidateId, runId, leaseToken,
        jobKey, leadId, consentVersion: 1, postUrl,
        answers: [{ name: "first_name", value: "Taylor" }], providerTokens: [], files: [] })),
      claimOneSend: vi.fn(async () => true), sendOnce,
      parseExactConfirmation: vi.fn(async () => ({ job,
        confirmation: "Application received for requisition 123456" })),
      writeReceiptCreateOnly: vi.fn(async () => {}),
      attestCreateOnly: vi.fn(async () => {}), triggerVerifier: vi.fn(async () => {}),
    };
    const config = { ledgerTable: "openapply-staging-run-ledger",
      reviewedTaskRoleArn: "arn:aws:iam::123456789012:role/openapply-reviewed-task",
      reviewedTaskDefinitionArn: taskArn,
      reviewedClusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/browser-cluster",
      privateVpceId: "vpce-1234abcd" };
    expect((await handlePrivateGreenhousePost(event, db, config, ports)).statusCode).toBe(204);
    expect(load).toHaveBeenCalledWith(candidateId, runId, leaseToken, taskInstanceArn);
    expect(sendOnce).toHaveBeenCalledTimes(1);
    const wrong = { ...event, requestContext: { identity: { ...event.requestContext?.identity,
      userArn: `arn:aws:sts::123456789012:assumed-role/openapply-reviewed-task/${"b".repeat(32)}` } } };
    expect((await handlePrivateGreenhousePost(wrong, db, config, ports)).statusCode).toBe(403);
    expect(sendOnce).toHaveBeenCalledTimes(1);
  });

  it("returns only the current exact run, form action, and reserved receipt", async () => {
    const f = fixture();
    await expect(f.load()).resolves.toMatchObject({ candidateId, runId,
      subjectId: "user-1", leaseToken,
      job, leadId, leadVerifiedAtEpoch: nowEpoch - 60,
      reviewedLeadFingerprint, consentVersion: 1,
      permitReviewedPostingUrl: canonicalUrl, permitApprovedAtEpoch: nowEpoch - 60,
      taskDefinitionArn: taskArn, taskArn: taskInstanceArn, postUrl, receiptArtifactId,
      approvedFormArtifactId: formArtifactId, approvedFormSha256: formSha256,
      entitlement: { pk: "SUBJECT#user-1", sk: "ENTITLEMENT#semester#cs_fixture",
        record: entitlement }, entitlementRevision: revision });
    expect(f.send.mock.calls.some(([command]) => command instanceof QueryCommand)).toBe(true);
  });

  it("fails closed until a trusted form-action review row exists", async () => {
    const f = fixture();
    f.rows.delete(`${pk}|REVIEWED_FORM_ACTION#${runId}`);
    await expect(f.load()).resolves.toBeNull();
  });

  it("rejects another authenticated ECS task even with the same run token", async () => {
    const f = fixture();
    await expect(f.load(taskInstanceArn.replace("aaaaaaaa", "bbbbbbbb")))
      .resolves.toBeNull();
  });

  it.each([
    { name: "deleted job seeker", key: "DELETED", change: { deletedAt: "now" } },
    { name: "revoked consent", key: `CONSENT#${runId}`, change: { state: "revoked" } },
    { name: "expired lease", key: "LEASE", change: { expiresAt: nowEpoch } },
    { name: "wrong lease", key: "LEASE", change: { ownerToken: receiptArtifactId } },
    { name: "unreviewed task", key: `TASK#${runId}`, change: { realSubmission: false } },
    { name: "different task instance", key: `TASK#${runId}`,
      change: { taskArn: taskInstanceArn.replace("aaaaaaaa", "bbbbbbbb") } },
    { name: "expired permit", key: `REAL_SUBMISSION_PERMIT#${runId}`,
      change: { expiresAtEpoch: nowEpoch } },
    { name: "changed permit job", key: `REAL_SUBMISSION_PERMIT#${runId}`,
      change: { jobKey: `JOB#${"f".repeat(64)}` } },
    { name: "changed form action job", key: `REVIEWED_FORM_ACTION#${runId}`,
      change: { postUrl: "https://boards.greenhouse.io/acme/jobs/654321/apply" } },
    { name: "cross-host action", key: `REVIEWED_FORM_ACTION#${runId}`,
      change: { postUrl: "https://boards.greenhouse.io.evil.test/acme/jobs/123456/apply" } },
    { name: "ambiguous slash in action", key: `REVIEWED_FORM_ACTION#${runId}`,
      change: { postUrl: "https://boards.greenhouse.io/acme//jobs/123456/apply" } },
    { name: "encoded action path", key: `REVIEWED_FORM_ACTION#${runId}`,
      change: { postUrl: "https://boards.greenhouse.io/%61cme/jobs/123456/apply" } },
    { name: "old form action", key: `REVIEWED_FORM_ACTION#${runId}`,
      change: { expiresAtEpoch: nowEpoch } },
    { name: "changed lead", key: "VERIFIED", change: { provenance: {
      ...lead.provenance, title: "Another job" } } },
    { name: "embedded lead", key: "VERIFIED",
      change: { embeddedApplicationUrl: "https://careers.acme.com/jobs/123456" } },
    { name: "missing intent", key: jobKey, change: { state: "uncertain" } },
    { name: "other receipt", key: jobKey, change: { receiptArtifactId: "invalid" } },
    { name: "different committed form job", key: `APPROVED_FORM_MANIFEST#${runId}`,
      change: { jobKey: `JOB#${"f".repeat(64)}` } },
    { name: "different committed form owner", key: `APPROVED_FORM_MANIFEST#${runId}`,
      change: { leaseToken: receiptArtifactId } },
  ])("rejects $name", async ({ key, change }) => {
    const f = fixture();
    if (key === "DELETED") f.put({ pk, sk: "DELETED", ...change });
    else f.patch(key === "VERIFIED" ? `LEAD#${leadId}` : pk, key, change);
    await expect(f.load()).resolves.toBeNull();
  });

  it("rejects lost paid access before returning the binding", async () => {
    const f = fixture();
    f.revokeEntitlement();
    await expect(f.load()).resolves.toBeNull();
  });

  it("rejects a legacy or noncanonical entitlement sort key", async () => {
    const f = fixture();
    f.setEntitlementKey("ENTITLEMENT#grant");
    await expect(f.load()).resolves.toBeNull();
  });

  it("rejects a paid replacement during the paginated entitlement read", async () => {
    const f = fixture();
    f.changeRevisionDuringQuery();
    await expect(f.load()).resolves.toBeNull();
  });

  it("fails closed when the reconciler revision row is absent", async () => {
    const f = fixture();
    f.rows.delete("SUBJECT#user-1|ACCESS_STATE");
    await expect(f.load()).resolves.toBeNull();
  });

  it("uses paid access when a longer free grant also exists", async () => {
    const f = fixture();
    f.addFreeGrant();
    await expect(f.load()).resolves.toMatchObject({
      entitlement: { sk: "ENTITLEMENT#semester#cs_fixture" },
      entitlementRevision: revision,
    });
  });
});

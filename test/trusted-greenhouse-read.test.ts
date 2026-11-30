import { describe, expect, it, vi } from "vitest";
import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { DynamoTrustedGreenhouseReadBinding,
  readTrustedGreenhousePosting, type TrustedGreenhouseReadBinding }
  from "../src/cloud/trusted-greenhouse-read.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const nowEpoch = 1_800_000_000;
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
const taskInstanceArn = "arn:aws:ecs:us-east-1:123456789012:task/openapply-staging-browser/1234";
const ownerTaskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-owner-read:2";
const ownerTaskInstanceArn = "arn:aws:ecs:us-east-1:123456789012:task/openapply-staging-browser/5678";
const ownerTaskRoleArn = "arn:aws:iam::123456789012:role/openapply-owner-read";
const reviewer = "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh";
const job = { provider: "greenhouse" as const, employerId: "acme", requisitionId: "123456" };
const jobKey = officialJobKey(job);
const pk = `CANDIDATE#${candidateId}`;
const postingUrl = "https://boards.greenhouse.io/acme/jobs/123456";
const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", status: "open", leadId,
  jobKey, canonicalUrl: postingUrl, sourceKey: `SOURCE#${"a".repeat(64)}`,
  expiresAt: nowEpoch + 600, verifiedAtEpoch: nowEpoch - 60,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true",
    title: "Engineer", company: "Acme", location: "Remote",
    descriptionText: "Build services", sourcePublishedAt: null } };
const fingerprint = officialLeadReviewFingerprint(lead);
const entitlement = { kind: "semester" as const, subjectId: "user-1",
  checkoutSessionId: "cs_fixture", paymentIntentId: "pi_fixture",
  startsAt: "2020-01-01T00:00:00Z", endsAt: "2099-01-01T00:00:00Z", revokedAt: null };
const revision = "00000000-0000-4000-8000-000000000006";

function ledgerFixture() {
  const rows = new Map<string, Record<string, unknown>>();
  const put = (row: Record<string, unknown>) => rows.set(`${row.pk}|${row.sk}`, row);
  put({ pk, sk: `RUN#${runId}`, candidateId, runId, subjectId: "user-1",
    consentVersion: 1, leadId, jobKey, job });
  put({ pk, sk: `TASK#${runId}`, candidateId, runId, state: "started",
    realSubmission: true, taskDefinitionArn: taskArn, taskArn: taskInstanceArn });
  put({ pk, sk: `OWNER_TASK#${runId}`, candidateId, runId, state: "started",
    purpose: "provider-read", taskDefinitionArn: ownerTaskDefinitionArn,
    taskRoleArn: ownerTaskRoleArn, taskArn: ownerTaskInstanceArn,
    leaseToken, jobKey, leadId, consentVersion: 1,
    expiresAt: nowEpoch + 120 });
  put({ pk, sk: `CONSENT#${runId}`, runId, version: 1, state: "granted" });
  put({ pk, sk: `DISPATCH#${runId}`, candidateId, runId, state: "launched" });
  put({ pk, sk: "LEASE", ownerToken: leaseToken, runId, expiresAt: nowEpoch + 120 });
  put({ pk, sk: `REAL_SUBMISSION_PERMIT#${runId}`, candidateId, runId,
    state: "approved", jobKey, leadId, reviewedPostingUrl: postingUrl,
    reviewedLeadFingerprint: fingerprint, consentVersion: 1,
    taskDefinitionArn: taskArn, approvedBy: reviewer,
    approvedAtEpoch: nowEpoch - 60, expiresAtEpoch: nowEpoch + 600 });
  put(lead);
  put({ pk: "SUBJECT#user-1", sk: "ACCESS_STATE", revision });
  let paid = true;
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof GetCommand) {
      expect(command.input.ConsistentRead).toBe(true);
      const key = command.input.Key as { pk: string; sk: string };
      return { Item: rows.get(`${key.pk}|${key.sk}`) };
    }
    if (command instanceof QueryCommand) return { Items: paid ? [{
      pk: "SUBJECT#user-1", sk: "ENTITLEMENT#semester#cs_fixture",
      record: entitlement,
    }] : [] };
    throw new Error("Unexpected ledger mutation");
  });
  const reader = new DynamoTrustedGreenhouseReadBinding(
    { send } as unknown as DynamoDBDocumentClient,
    "openapply-staging-run-ledger", "openapply-staging-entitlements",
    ownerTaskDefinitionArn, ownerTaskRoleArn, [reviewer], () => nowEpoch * 1000);
  const load = () => reader.load(candidateId, runId, leaseToken, ownerTaskInstanceArn);
  const patch = (rowPk: string, sk: string, values: Record<string, unknown>) => {
    const old = rows.get(`${rowPk}|${sk}`);
    if (!old) throw new Error("Missing fixture row");
    put({ ...old, ...values });
  };
  return { rows, put, patch, load, send, noPaid: () => { paid = false; } };
}

describe("trusted Greenhouse posting read binding", () => {
  it("binds a separately allowed provider-material task without changing the exact job", async () => {
    const f = ledgerFixture();
    const materialDefinition = ownerTaskDefinitionArn.replace("owner-read:2", "owner-material:9");
    const materialRole = ownerTaskRoleArn.replace("owner-read", "owner-material");
    f.patch(pk, `OWNER_TASK#${runId}`, { purpose: "provider-material",
      taskDefinitionArn: materialDefinition, taskRoleArn: materialRole });
    f.put({ pk, sk: jobKey, state: "submit_intent", runId, ownerToken: leaseToken,
      consentVersion: 1, receiptArtifactId: "00000000-0000-4000-8000-000000000005" });
    const reader = new DynamoTrustedGreenhouseReadBinding(
      { send: f.send } as unknown as DynamoDBDocumentClient,
      "openapply-staging-run-ledger", "openapply-staging-entitlements",
      ownerTaskDefinitionArn, ownerTaskRoleArn, [reviewer], () => nowEpoch * 1000,
      { taskDefinitionArn: materialDefinition, taskRoleArn: materialRole });
    await expect(reader.load(candidateId, runId, leaseToken, ownerTaskInstanceArn))
      .resolves.toMatchObject({ taskDefinitionArn: materialDefinition,
        taskArn: ownerTaskInstanceArn, jobKey, leadId, leaseToken });
    const intent = f.rows.get(`${pk}|${jobKey}`)!;
    f.rows.delete(`${pk}|${jobKey}`);
    await expect(reader.load(candidateId, runId, leaseToken, ownerTaskInstanceArn))
      .resolves.toBeNull();
    f.put(intent);
    const oldReader = new DynamoTrustedGreenhouseReadBinding(
      { send: f.send } as unknown as DynamoDBDocumentClient,
      "openapply-staging-run-ledger", "openapply-staging-entitlements",
      ownerTaskDefinitionArn, ownerTaskRoleArn, [reviewer], () => nowEpoch * 1000);
    await expect(oldReader.load(candidateId, runId, leaseToken, ownerTaskInstanceArn))
      .resolves.toBeNull();
    f.patch(pk, jobKey, { receiptSha256: "a".repeat(64) });
    await expect(reader.load(candidateId, runId, leaseToken, ownerTaskInstanceArn))
      .resolves.toBeNull();
    f.patch(pk, jobKey, { receiptSha256: undefined });
    f.patch(pk, "LEASE", { ownerToken: runId });
    await expect(reader.load(candidateId, runId, leaseToken, ownerTaskInstanceArn))
      .resolves.toBeNull();
  });
  it("binds the reviewed task, exact official job, permit, lease and paid row", async () => {
    const f = ledgerFixture();
    await expect(f.load()).resolves.toMatchObject({ candidateId, runId, leaseToken,
      taskDefinitionArn: ownerTaskDefinitionArn, taskArn: ownerTaskInstanceArn, jobKey, leadId, postingUrl,
      reviewedLeadFingerprint: fingerprint, entitlementRevision: revision });
    expect(f.send.mock.calls.some(([command]) => command instanceof QueryCommand)).toBe(true);
  });

  it.each([
    ["deletion", "DELETED", { deletedAt: "now" }],
    ["revoked consent", `CONSENT#${runId}`, { state: "revoked" }],
    ["terminal dispatch", `DISPATCH#${runId}`, { state: "needs_human" }],
    ["expired lease", "LEASE", { expiresAt: nowEpoch }],
    ["preview task", `TASK#${runId}`, { realSubmission: false }],
    ["wrong task revision", `TASK#${runId}`, { taskDefinitionArn: taskArn.replace(":7", ":8") }],
    ["browser task impersonates owner", `TASK#${runId}`, { taskArn: ownerTaskInstanceArn }],
    ["wrong owner task purpose", `OWNER_TASK#${runId}`, { purpose: "preview" }],
    ["wrong owner task revision", `OWNER_TASK#${runId}`, { taskDefinitionArn: taskArn }],
    ["wrong owner task role", `OWNER_TASK#${runId}`, { taskRoleArn: "arn:aws:iam::123456789012:role/other" }],
    ["wrong owner lease", `OWNER_TASK#${runId}`, { leaseToken: runId }],
    ["expired owner task", `OWNER_TASK#${runId}`, { expiresAt: nowEpoch }],
    ["wrong owner task instance", `OWNER_TASK#${runId}`, { taskArn: taskInstanceArn }],
    ["expired permit", `REAL_SUBMISSION_PERMIT#${runId}`, { expiresAtEpoch: nowEpoch }],
    ["changed permit job", `REAL_SUBMISSION_PERMIT#${runId}`, { jobKey: `JOB#${"f".repeat(64)}` }],
    ["other posting", "VERIFIED", { canonicalUrl: "https://boards.greenhouse.io/acme/jobs/654321" }],
    ["changed lead facts", "VERIFIED", { provenance: { ...lead.provenance, title: "Other job" } }],
  ])("rejects %s", async (_name, sk, change) => {
    const f = ledgerFixture();
    if (sk === "DELETED") f.put({ pk, sk, ...change });
    else f.patch(sk === "VERIFIED" ? `LEAD#${leadId}` : pk, sk, change);
    await expect(f.load()).resolves.toBeNull();
  });

  it("rejects a submit intent or missing paid access", async () => {
    const f = ledgerFixture();
    f.put({ pk, sk: jobKey, state: "submit_intent", runId });
    await expect(f.load()).resolves.toBeNull();
    f.rows.delete(`${pk}|${jobKey}`);
    f.noPaid();
    await expect(f.load()).resolves.toBeNull();
  });
});

const binding: TrustedGreenhouseReadBinding = { candidateId, runId,
  subjectId: "user-1", leaseToken, taskDefinitionArn: ownerTaskDefinitionArn,
  taskArn: ownerTaskInstanceArn, jobKey, leadId,
  postingUrl, reviewedLeadFingerprint: fingerprint, leadVerifiedAtEpoch: nowEpoch - 60,
  permitApprovedAtEpoch: nowEpoch - 60, consentVersion: 1,
  entitlementSk: "ENTITLEMENT#semester#cs_fixture", entitlementRevision: revision };
const request = { candidateId, runId, leaseToken, method: "GET" as const };
const html = "<html>Official job</html>";
const embedUrl = "https://job-boards.greenhouse.io/embed/job_app?for=acme&token=123456";
function htmlResponse(status = 200, url = postingUrl, contentType = "text/html") {
  const response = new Response(html, { status, headers: { "content-type": contentType } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}
function readPorts() {
  const authenticateCaller = vi.fn(async () => ({ candidateId, runId,
    taskDefinitionArn: ownerTaskDefinitionArn, taskArn: ownerTaskInstanceArn }));
  const loadBinding = vi.fn(async () => binding as TrustedGreenhouseReadBinding | null);
  const fetchOnce = vi.fn(async () => htmlResponse());
  return { authenticateCaller, loadBinding, fetchOnce };
}

describe("trusted read-only transport", () => {
  it("fetches only the bound posting with GET and rechecks authorization", async () => {
    const ports = readPorts();
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toMatchObject({
      status: 200, url: postingUrl, contentType: "text/html",
      body: Buffer.from(html),
    });
    expect(ports.fetchOnce).toHaveBeenCalledWith(postingUrl, expect.objectContaining({
      method: "GET", redirect: "manual", headers: { accept: "text/html" },
    }));
    expect(ports.loadBinding).toHaveBeenCalledTimes(2);
  });

  it("derives the exact classic form embed from the reviewed posting", async () => {
    const ports = readPorts();
    ports.fetchOnce.mockImplementation(async () => htmlResponse(200, embedUrl));
    await expect(readTrustedGreenhousePosting({ ...request, resource: "embed" }, ports))
      .resolves.toMatchObject({ status: 200, url: embedUrl, body: Buffer.from(html) });
    expect(ports.fetchOnce).toHaveBeenCalledWith(embedUrl, expect.objectContaining({
      method: "GET", redirect: "manual", headers: { accept: "text/html" },
    }));
    expect(ports.loadBinding).toHaveBeenCalledTimes(2);
  });

  it("rejects a changed or redirected embed without returning form bytes", async () => {
    const ports = readPorts();
    ports.fetchOnce.mockImplementation(async () => htmlResponse(200, `${embedUrl}&other=1`));
    await expect(readTrustedGreenhousePosting({ ...request, resource: "embed" }, ports))
      .resolves.toBeNull();
    ports.fetchOnce.mockImplementation(async () => htmlResponse(200, embedUrl));
    ports.loadBinding.mockResolvedValueOnce(binding).mockResolvedValueOnce(null);
    await expect(readTrustedGreenhousePosting({ ...request, resource: "embed" }, ports))
      .resolves.toBeNull();
  });

  it("cannot use POST or an unauthenticated or cross-run caller", async () => {
    const ports = readPorts();
    await expect(readTrustedGreenhousePosting({ ...request, method: "POST" } as never,
      ports)).resolves.toBeNull();
    ports.authenticateCaller.mockResolvedValueOnce({ candidateId, runId: leadId,
      taskDefinitionArn: ownerTaskDefinitionArn, taskArn: ownerTaskInstanceArn });
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
    expect(ports.fetchOnce).not.toHaveBeenCalled();
  });

  it("rejects a forged task instance or non-Greenhouse URL before fetch", async () => {
    const ports = readPorts();
    ports.authenticateCaller.mockResolvedValueOnce({ candidateId, runId,
      taskDefinitionArn: ownerTaskDefinitionArn, taskArn: taskInstanceArn });
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
    ports.loadBinding.mockResolvedValueOnce({ ...binding,
      postingUrl: "https://boards.greenhouse.io.evil.test/acme/jobs/123456" });
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
    expect(ports.fetchOnce).not.toHaveBeenCalled();
  });

  it("rejects redirects, wrong origin, non-HTML and access lost during read", async () => {
    const ports = readPorts();
    ports.fetchOnce.mockResolvedValueOnce(htmlResponse(302));
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
    ports.fetchOnce.mockResolvedValueOnce(htmlResponse(200, "https://evil.test/job"));
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
    ports.fetchOnce.mockResolvedValueOnce(htmlResponse(200, postingUrl, "application/json"));
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
    ports.loadBinding.mockResolvedValueOnce(binding).mockResolvedValueOnce(null);
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
  });

  it("bounds response size and returns no body for HEAD", async () => {
    const ports = readPorts();
    const huge = new Response("x".repeat(512 * 1024 + 1),
      { status: 200, headers: { "content-type": "text/html" } });
    Object.defineProperty(huge, "url", { value: postingUrl });
    ports.fetchOnce.mockResolvedValueOnce(huge);
    await expect(readTrustedGreenhousePosting(request, ports)).resolves.toBeNull();
    await expect(readTrustedGreenhousePosting({ ...request, method: "HEAD" },
      ports)).resolves.toMatchObject({ body: new Uint8Array() });
  });
});

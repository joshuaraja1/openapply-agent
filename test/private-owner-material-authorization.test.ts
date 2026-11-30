import { describe, expect, it, vi } from "vitest";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { handleOwnerMaterialAuthorization, authorizeOwnerMaterialBeforeSecret }
  from "../src/cloud/private-owner-material-authorization.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const taskId = "a".repeat(32);
const roleArn = "arn:aws:iam::123456789012:role/openapply-owner-material";
const signingSecretArn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:openapply/staging/owner-material/key-a1b2c3";
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`;
const browserDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-browser:3";
const leadId = "55555555-5555-4555-8555-555555555555";
const jobKey = `JOB#${"a".repeat(64)}`;
const postingUrl = "https://job-boards.greenhouse.io/fictional/jobs/1234";
const lead = { leadId, jobKey, status: "open", canonicalUrl: postingUrl,
  expiresAt: 2_000, sourceKey: `SOURCE#${"b".repeat(64)}`,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: postingUrl, title: "Fictional engineer", company: "Fictional",
    location: null, descriptionText: "Test only", sourcePublishedAt: null } };
const leadFingerprint = officialLeadReviewFingerprint(lead);
const config = {
  ledgerTable: "openapply-staging-run-ledger", reviewedTaskRoleArn: roleArn,
  reviewedTaskDefinitionArn:
    "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-owner-material:7",
  reviewedClusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed",
  privateVpceId: "vpce-a1b2c3",
  signingSecretArn,
};
const event = {
  httpMethod: "POST", body: "",
  pathParameters: { candidateId, runId },
  headers: { "x-openapply-lease-token": leaseToken, "x-openapply-task-arn": taskArn,
    "x-openapply-signing-secret-arn": signingSecretArn },
  requestContext: { identity: { userArn:
    `arn:aws:sts::123456789012:assumed-role/openapply-owner-material/${taskId}`,
    vpceId: "vpce-a1b2c3" } },
};
const active = { candidateId, runId, leaseToken, taskArn,
  state: "started", purpose: "provider-material", taskDefinitionArn: config.reviewedTaskDefinitionArn,
  taskRoleArn: roleArn, expiresAt: 2_000, jobKey, leadId, consentVersion: 1 };
const rows: Record<string, unknown> = {
  [`OWNER_TASK#${runId}`]: active,
  LEASE: { ownerToken: leaseToken, runId, expiresAt: 2_000 },
  [`RUN#${runId}`]: { candidateId, runId, consentVersion: 1, jobKey, leadId,
    job: { provider: "greenhouse", employerId: "fictional", requisitionId: "1234" } },
  [`CONSENT#${runId}`]: { runId, version: 1, state: "granted", scope: "apply-one-job" },
  [`REAL_SUBMISSION_PERMIT#${runId}`]: { candidateId, runId, consentVersion: 1,
    state: "approved", expiresAtEpoch: 2_000, jobKey, leadId,
    taskDefinitionArn: browserDefinitionArn, reviewedPostingUrl: postingUrl,
    reviewedLeadFingerprint: leadFingerprint },
  [`REVIEWED_FORM_ACTION#${runId}`]: { candidateId, runId, consentVersion: 1,
    state: "reviewed", jobKey, leadId, ownerToken: leaseToken,
    expiresAtEpoch: 2_000, taskDefinitionArn: browserDefinitionArn,
    postUrl: `${postingUrl}/apply`, reviewedLeadFingerprint: leadFingerprint },
  [`TASK#${runId}`]: { candidateId, runId, state: "started", realSubmission: true,
    taskDefinitionArn: browserDefinitionArn },
  [jobKey]: { state: "submit_intent", runId, ownerToken: leaseToken,
    consentVersion: 1, receiptArtifactId: "66666666-6666-4666-8666-666666666666" },
  VERIFIED: lead,
};

function dbWith(overrides: Record<string, unknown> = {}) {
  return { send: vi.fn(async (command: GetCommand) => ({
    Item: { ...rows, ...overrides }[String(command.input.Key?.sk)],
  })) };
}

describe("private owner material authorization", () => {
  it("authorizes only a strongly consistent active exact-task row", async () => {
    const db = dbWith();
    const send = vi.fn(async (command: GetCommand) => {
      expect(command.input).toMatchObject({ TableName: config.ledgerTable,
        ConsistentRead: true });
      expect(command.input.Key?.pk).toBe(command.input.Key?.sk === "VERIFIED"
        ? `LEAD#${leadId}` : `CANDIDATE#${candidateId}`);
      return db.send(command);
    });
    const readSigningSecret = vi.fn(async () => "PRIVATE KEY");
    expect(await handleOwnerMaterialAuthorization(event, { send } as never, config,
      readSigningSecret, 1_999)).toMatchObject({ statusCode: 200, body: "PRIVATE KEY" });
    expect(readSigningSecret).toHaveBeenCalledOnce();
  });

  it("rejects mismatched task, stale lease, expired task and wrong IAM caller", async () => {
    const readSigningSecret = vi.fn(async () => "PRIVATE KEY");
    const check = async (item: unknown, changedEvent = event, now = 1_999) =>
      handleOwnerMaterialAuthorization(changedEvent,
        dbWith({ [`OWNER_TASK#${runId}`]: item }) as never,
        config, readSigningSecret, now);
    expect((await check({ ...active, taskArn: taskArn.replace(taskId, "b".repeat(32)) })).statusCode)
      .toBe(403);
    expect((await check({ ...active, leaseToken: "44444444-4444-4444-8444-444444444444" })).statusCode)
      .toBe(403);
    expect((await check(active, event, 2_000)).statusCode).toBe(403);
    expect((await check(active, { ...event, requestContext: { identity: { ...event.requestContext.identity,
      userArn: event.requestContext.identity.userArn.replace(taskId, "b".repeat(32)) } } })).statusCode)
      .toBe(403);
    expect((await check(active, { ...event, headers: { ...event.headers,
      "x-openapply-task-arn": taskArn.replace(taskId, "b".repeat(32)) } })).statusCode)
      .toBe(403);
    expect(readSigningSecret).not.toHaveBeenCalled();
  });

  it("keeps the key private when the lease rotates or deletion starts", async () => {
    const readSigningSecret = vi.fn(async () => "PRIVATE KEY");
    const rotated = await handleOwnerMaterialAuthorization(event,
      dbWith({ LEASE: { ownerToken: "44444444-4444-4444-8444-444444444444",
        runId, expiresAt: 2_000 } }) as never, config, readSigningSecret, 1_999);
    const deleted = await handleOwnerMaterialAuthorization(event,
      dbWith({ DELETED: { state: "pending" } }) as never,
      config, readSigningSecret, 1_999);
    expect(rotated.statusCode).toBe(403);
    expect(deleted.statusCode).toBe(403);
    expect(readSigningSecret).not.toHaveBeenCalled();
  });

  it("denies changed permit identity and an exact-job confirmed receipt", async () => {
    const readSigningSecret = vi.fn(async () => "PRIVATE KEY");
    const mismatchedPermit = await handleOwnerMaterialAuthorization(event,
      dbWith({ [`REAL_SUBMISSION_PERMIT#${runId}`]: { ...rows[`REAL_SUBMISSION_PERMIT#${runId}`] as object,
        jobKey: `JOB#${"b".repeat(64)}` } }) as never,
      config, readSigningSecret, 1_999);
    const wrongBrowserTask = await handleOwnerMaterialAuthorization(event,
      dbWith({ [`TASK#${runId}`]: { ...rows[`TASK#${runId}`] as object,
        taskDefinitionArn: config.reviewedTaskDefinitionArn } }) as never,
      config, readSigningSecret, 1_999);
    const confirmed = await handleOwnerMaterialAuthorization(event,
      dbWith({ [jobKey]: { ...rows[jobKey] as object, state: "confirmed",
        receiptSha256: "c".repeat(64), exactJobConfirmed: true } }) as never,
      config, readSigningSecret, 1_999);
    expect([mismatchedPermit.statusCode, wrongBrowserTask.statusCode,
      confirmed.statusCode]).toEqual([403, 403, 403]);
    expect(readSigningSecret).not.toHaveBeenCalled();
  });

  it("denies stale or malformed exact-job submit intent", async () => {
    const readSigningSecret = vi.fn(async () => "PRIVATE KEY");
    for (const changed of [{ consentVersion: 2 }, { receiptArtifactId: "bad-id" }]) {
      const result = await handleOwnerMaterialAuthorization(event,
        dbWith({ [jobKey]: { ...rows[jobKey] as object, ...changed } }) as never,
        config, readSigningSecret, 1_999);
      expect(result.statusCode).toBe(403);
    }
    expect(readSigningSecret).not.toHaveBeenCalled();
  });

  it("denies expired reviewed action or official lead while owner row remains active", async () => {
    const readSigningSecret = vi.fn(async () => "PRIVATE KEY");
    for (const overrides of [
      { [`REVIEWED_FORM_ACTION#${runId}`]: {
        ...rows[`REVIEWED_FORM_ACTION#${runId}`] as object, expiresAtEpoch: 1_999 } },
      { VERIFIED: { ...lead, expiresAt: 1_999 } },
      { VERIFIED: { ...lead, status: "closed" } },
    ]) {
      const result = await handleOwnerMaterialAuthorization(event,
        dbWith(overrides) as never, config, readSigningSecret, 1_999);
      expect(result.statusCode).toBe(403);
    }
    expect(readSigningSecret).not.toHaveBeenCalled();
  });

  it("rejects duplicate or conflicting API Gateway headers before secret access", async () => {
    const readSigningSecret = vi.fn(async () => "PRIVATE KEY");
    const send = dbWith().send;
    const check = async (multiValueHeaders: Record<string, unknown>) =>
      handleOwnerMaterialAuthorization({ ...event, multiValueHeaders },
        { send } as never, config, readSigningSecret, 1_999);
    expect((await check({ "X-OpenApply-Lease-Token": [leaseToken, leaseToken] })).statusCode)
      .toBe(403);
    expect((await check({ "x-openapply-lease-token": [
      "44444444-4444-4444-8444-444444444444"] })).statusCode).toBe(403);
    expect((await check({ "x-openapply-task-arn": [taskArn, taskArn] })).statusCode)
      .toBe(403);
    expect((await check({ "x-openapply-signing-secret-arn": [signingSecretArn,
      signingSecretArn] })).statusCode).toBe(403);
    expect(readSigningSecret).not.toHaveBeenCalled();
    expect((await check({ "X-OpenApply-Lease-Token": [leaseToken] })).statusCode)
      .toBe(200);
  });

  it("signs the exact private path and sends no identifiers in URL query", async () => {
    const target = "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com"
      + `/staging/owner-material/authorize/${candidateId}/${runId}`;
    const fetcher = vi.fn(async (url: URL, init: RequestInit) => {
      expect(url.href).toBe(target);
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).get("x-openapply-lease-token")).toBe(leaseToken);
      expect(new Headers(init.headers).get("x-openapply-task-arn")).toBe(taskArn);
      expect(new Headers(init.headers).get("x-openapply-signing-secret-arn"))
        .toBe(signingSecretArn);
      const response = new Response("PRIVATE KEY", { status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" } });
      Object.defineProperty(response, "url", { value: target });
      return response;
    });
    expect(await authorizeOwnerMaterialBeforeSecret({ privateBaseUrl:
      "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging",
      region: "us-east-1", endpointId: "vpce-a1b2c3" },
    { candidateId, runId, leaseToken, taskArn, signingSecretArn },
    { credentials: async () => ({ accessKeyId: "AKID", secretAccessKey: "SECRET" }),
      fetcher: fetcher as typeof fetch })).toBe("PRIVATE KEY");
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

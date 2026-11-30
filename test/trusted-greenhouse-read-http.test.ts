import { describe, expect, it, vi } from "vitest";
import { authenticatePrivateReadCaller, authenticatePrivatePostCaller,
  handlePrivateGreenhouseRead,
  type PrivateReadConfig, type PrivateReadEvent } from
  "../src/cloud/trusted-greenhouse-read-http.js";
import type { TrustedGreenhouseReadBinding } from "../src/cloud/trusted-greenhouse-read.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const taskId = "a".repeat(32);
const taskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-reviewed:7";
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/browser-cluster/${taskId}`;
const clusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/browser-cluster";
const roleArn = "arn:aws:iam::123456789012:role/openapply-reviewed-task";
const config: PrivateReadConfig = { ledgerTable: "openapply-staging-run-ledger",
  reviewedTaskRoleArn: roleArn, reviewedTaskDefinitionArn: taskDefinitionArn,
  reviewedClusterArn: clusterArn,
  privateVpceId: "vpce-1234abcd" };
const event: PrivateReadEvent = { httpMethod: "GET",
  pathParameters: { candidateId, runId }, headers: { "x-openapply-lease-token": leaseToken },
  requestContext: { identity: { vpceId: config.privateVpceId,
    userArn: `arn:aws:sts::123456789012:assumed-role/openapply-reviewed-task/${taskId}` } } };
const task = { candidateId, runId, taskArn, taskDefinitionArn, state: "started",
  purpose: "provider-read", taskRoleArn: roleArn, expiresAt: 1_900_000_000 };
const db = { send: vi.fn(async (_command: unknown) => ({ Item: task })) };
const binding: TrustedGreenhouseReadBinding = { candidateId, runId, leaseToken,
  taskArn, taskDefinitionArn, subjectId: "subject", jobKey: `JOB#${"f".repeat(64)}`,
  leadId: "44444444-4444-4444-8444-444444444444",
  postingUrl: "https://boards.greenhouse.io/acme/jobs/12345",
  reviewedLeadFingerprint: "e".repeat(64), leadVerifiedAtEpoch: 1,
  permitApprovedAtEpoch: 1, consentVersion: 1,
  entitlementSk: "ENTITLEMENT#monthly#paid", entitlementRevision: "1" };

function htmlResponse(url = binding.postingUrl) {
  const response = new Response("<html>job</html>", { status: 200,
    headers: { "content-type": "text/html" } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

describe("private Greenhouse read adapter", () => {
  it("binds the AWS_IAM task session and private endpoint to the persisted exact task", async () => {
    expect(await authenticatePrivateReadCaller(event, candidateId, runId, db, config))
      .toEqual({ candidateId, runId, taskArn, taskDefinitionArn });
    expect((db.send.mock.calls.at(-1)?.[0] as { input: unknown }).input).toMatchObject({
      TableName: config.ledgerTable, ConsistentRead: true,
      Key: { pk: `CANDIDATE#${candidateId}`, sk: `OWNER_TASK#${runId}` } });
  });

  it("keeps owner-read and browser-post task identities separate", async () => {
    expect(await authenticatePrivatePostCaller(event, candidateId, runId, db, config))
      .toBeNull();
    expect(await authenticatePrivateReadCaller(event, candidateId, runId,
      { send: async () => ({ Item: { ...task, purpose: undefined,
        realSubmission: true } }) } as unknown as typeof db, config)).toBeNull();
  });

  it("accepts only an explicitly enabled exact material task role, definition and row", async () => {
    const materialRole = "arn:aws:iam::123456789012:role/openapply-material-task";
    const materialDefinition = taskDefinitionArn.replace("openapply-reviewed:7",
      "openapply-material:9");
    const materialClusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/openapply-staging-owner-material";
    const materialTaskArn = `${materialClusterArn.replace(":cluster/", ":task/")}/${taskId}`;
    const materialConfig = { ...config, materialTaskRoleArn: materialRole,
      materialTaskDefinitionArn: materialDefinition, materialClusterArn };
    const materialEvent = { ...event, requestContext: { identity: {
      vpceId: config.privateVpceId,
      userArn: `arn:aws:sts::123456789012:assumed-role/openapply-material-task/${taskId}`,
    } } };
    const materialRow = { ...task, purpose: "provider-material",
      taskRoleArn: materialRole, taskDefinitionArn: materialDefinition,
      taskArn: materialTaskArn };
    const materialDb = { send: async () => ({ Item: materialRow }) } as unknown as typeof db;
    expect(await authenticatePrivateReadCaller(materialEvent, candidateId, runId,
      materialDb, config)).toBeNull();
    expect(await authenticatePrivateReadCaller(materialEvent, candidateId, runId,
      materialDb, materialConfig)).toEqual({ candidateId, runId, taskArn: materialTaskArn,
      taskDefinitionArn: materialDefinition });
    expect(await authenticatePrivateReadCaller(materialEvent, candidateId, runId,
      materialDb, { ...config, materialTaskRoleArn: materialRole,
        materialTaskDefinitionArn: materialDefinition })).toBeNull();
    expect(await authenticatePrivateReadCaller(materialEvent, candidateId, runId,
      materialDb, { ...materialConfig, materialClusterArn: clusterArn })).toBeNull();
    for (const changed of [
      { ...materialRow, taskArn },
      { ...materialRow, purpose: "provider-read" },
      { ...materialRow, taskDefinitionArn },
      { ...materialRow, taskRoleArn: roleArn },
      { ...materialRow, expiresAt: 0 },
    ]) expect(await authenticatePrivateReadCaller(materialEvent, candidateId, runId,
      { send: async () => ({ Item: changed }) } as unknown as typeof db,
      materialConfig)).toBeNull();
  });

  it.each([
    ["wrong endpoint", { ...event, requestContext: { identity: { ...event.requestContext?.identity,
      vpceId: "vpce-bad" } } }, task],
    ["wrong role", { ...event, requestContext: { identity: { ...event.requestContext?.identity,
      userArn: `arn:aws:sts::123456789012:assumed-role/other/${taskId}` } } }, task],
    ["different task", { ...event, requestContext: { identity: { ...event.requestContext?.identity,
      userArn: `arn:aws:sts::123456789012:assumed-role/openapply-reviewed-task/${"b".repeat(32)}` } } }, task],
    ["different cluster", event, { ...task,
      taskArn: `arn:aws:ecs:us-east-1:123456789012:task/other-cluster/${taskId}` }],
    ["wrong definition", event, { ...task, taskDefinitionArn: taskDefinitionArn.replace(":7", ":8") }],
    ["wrong stored role", event, { ...task, taskRoleArn: "arn:aws:iam::123456789012:role/other" }],
    ["not started", event, { ...task, state: "stopped" }],
    ["wrong purpose", event, { ...task, purpose: "browser" }],
  ])("rejects %s", async (_name, attempted, stored) => {
    expect(await authenticatePrivateReadCaller(attempted, candidateId, runId,
      { send: async () => ({ Item: stored }) } as unknown as typeof db, config)).toBeNull();
  });

  it("serves only a bounded trusted GET/HEAD response and never accepts POST", async () => {
    const fetchOnce = vi.fn(async () => htmlResponse());
    const loadBinding = vi.fn(async () => binding);
    const result = await handlePrivateGreenhouseRead(event, db, config, loadBinding, fetchOnce);
    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(false);
    expect(result.body).toBe("<html>job</html>");
    expect(fetchOnce).toHaveBeenCalledWith(binding.postingUrl,
      expect.objectContaining({ method: "GET", redirect: "manual",
        headers: { accept: "text/html" } }));
    expect(loadBinding).toHaveBeenCalledTimes(2);
    fetchOnce.mockClear();
    expect((await handlePrivateGreenhouseRead({ ...event, httpMethod: "POST" }, db,
      config, loadBinding, fetchOnce)).statusCode).toBe(405);
    expect(fetchOnce).not.toHaveBeenCalled();
    const head = await handlePrivateGreenhouseRead({ ...event, httpMethod: "HEAD" },
      db, config, loadBinding, fetchOnce);
    expect(head.statusCode).toBe(200);
    expect(head.body).toBe("");
  });

  it("serves only the derived embed selector and rejects extra query controls", async () => {
    const embed = "https://job-boards.greenhouse.io/embed/job_app?for=acme&token=12345";
    const fetchOnce = vi.fn(async () => htmlResponse(embed));
    const selected = { ...event, queryStringParameters: { resource: "embed" } };
    const result = await handlePrivateGreenhouseRead(selected, db, config,
      async () => binding, fetchOnce);
    expect(result.statusCode).toBe(200);
    expect(fetchOnce).toHaveBeenCalledWith(embed, expect.objectContaining({ method: "GET" }));
    fetchOnce.mockClear();
    for (const queryStringParameters of [
      { resource: "other" },
      { resource: "embed", url: "https://evil.example" },
      { leaseToken },
    ]) {
      expect((await handlePrivateGreenhouseRead({ ...event, queryStringParameters }, db,
        config, async () => binding, fetchOnce)).statusCode).toBe(400);
    }
    expect(fetchOnce).not.toHaveBeenCalled();
  });

  it("rejects missing, duplicate, and conflicting lease headers", async () => {
    const fetchOnce = vi.fn(async () => htmlResponse());
    const loadBinding = vi.fn(async () => binding);
    for (const attempted of [
      { ...event, headers: {} },
      { ...event, headers: { "x-openapply-lease-token": leaseToken,
        "X-OpenApply-Lease-Token": leaseToken } },
      { ...event, multiValueHeaders: { "x-openapply-lease-token": [leaseToken, leaseToken] } },
      { ...event, multiValueHeaders: { "x-openapply-lease-token": [
        "99999999-9999-4999-8999-999999999999"] } },
    ]) {
      expect((await handlePrivateGreenhouseRead(attempted, db, config,
        loadBinding, fetchOnce)).statusCode).toBe(400);
    }
    expect(fetchOnce).not.toHaveBeenCalled();
    expect(loadBinding).not.toHaveBeenCalled();
  });

  it("rejects non-UTF-8 HTML instead of returning base64 text", async () => {
    const fetchOnce = vi.fn(async () => {
      const response = new Response(new Uint8Array([0xff, 0xfe]), { status: 200,
        headers: { "content-type": "text/html" } });
      Object.defineProperty(response, "url", { value: binding.postingUrl });
      return response;
    });
    expect((await handlePrivateGreenhouseRead(event, db, config,
      async () => binding, fetchOnce)).statusCode).toBe(403);
  });

  it("fails closed on spoofed headers, missing IAM context, body, or revoked binding", async () => {
    const fetchOnce = vi.fn(async () => htmlResponse());
    const loadBinding = vi.fn().mockResolvedValueOnce(binding).mockResolvedValueOnce(null);
    const spoofed = { ...event, headers: { "x-openapply-lease-token": leaseToken,
      "x-task-arn": taskArn },
      requestContext: { identity: { vpceId: config.privateVpceId } } };
    expect((await handlePrivateGreenhouseRead(spoofed, db, config,
      async () => binding, fetchOnce)).statusCode).toBe(403);
    expect((await handlePrivateGreenhouseRead({ ...event, body: "{}" }, db, config,
      async () => binding, fetchOnce)).statusCode).toBe(400);
    expect((await handlePrivateGreenhouseRead(event, db, config,
      loadBinding, fetchOnce)).statusCode).toBe(403);
  });
});

import { describe, expect, it, vi } from "vitest";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { handlePrivateGreenhousePost, type PrivatePostEvent }
  from "../src/cloud/trusted-greenhouse-post-http.js";
import type { PrivateReadConfig } from "../src/cloud/trusted-greenhouse-read-http.js";
import type { TrustedEmployerPostPorts, TrustedPostBinding }
  from "../src/cloud/trusted-employer-post.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const leadId = "44444444-4444-4444-8444-444444444444";
const taskId = "a".repeat(32);
const taskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-reviewed:7";
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/browser-cluster/${taskId}`;
const postUrl = "https://boards.greenhouse.io/acme/jobs/12345/apply";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "12345" };
const config: PrivateReadConfig = { ledgerTable: "openapply-staging-run-ledger",
  reviewedTaskRoleArn: "arn:aws:iam::123456789012:role/openapply-reviewed-task",
  reviewedTaskDefinitionArn: taskDefinitionArn,
  reviewedClusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/browser-cluster",
  privateVpceId: "vpce-1234abcd" };
const task = { candidateId, runId, taskArn, taskDefinitionArn, state: "started",
  realSubmission: true };
const manifest = { candidateId, runId, leaseToken, leadId,
  jobKey: officialJobKey(job), consentVersion: 1, postUrl,
  answers: [{ name: "first_name", value: "Taylor" }], providerTokens: [], files: [] };
const binding = { candidateId, runId, leaseToken, leadId, taskArn, taskDefinitionArn,
  job, subjectId: "user-1", consentVersion: 1, postUrl,
  receiptArtifactId: "55555555-5555-4555-8555-555555555555" } as TrustedPostBinding & { taskArn: string };

function event(body = "first_name=Taylor"): PrivatePostEvent {
  return { httpMethod: "POST", pathParameters: { candidateId, runId },
    requestContext: { identity: { vpceId: config.privateVpceId,
      userArn: `arn:aws:sts::123456789012:assumed-role/openapply-reviewed-task/${taskId}` } },
    headers: { "Content-Type": "application/json" }, isBase64Encoded: false,
    body: JSON.stringify({ leaseToken, url: postUrl,
      contentType: "application/x-www-form-urlencoded",
      bodyBase64: Buffer.from(body).toString("base64") }) };
}

function fixture() {
  let claimed = false;
  const sendOnce = vi.fn(async () => ({ status: 200, url: postUrl,
    body: Buffer.from("Application received for requisition 12345") }));
  const ports: TrustedEmployerPostPorts = {
    loadAuthorizedBinding: vi.fn(async () => binding),
    loadApprovedFormManifest: vi.fn(async () => manifest),
    claimOneSend: vi.fn(async () => { if (claimed) return false; claimed = true; return true; }),
    sendOnce,
    parseExactConfirmation: vi.fn(async () => ({ job,
      confirmation: "Application received for requisition 12345" })),
    writeReceiptCreateOnly: vi.fn(async () => {}),
    attestCreateOnly: vi.fn(async () => {}),
    triggerVerifier: vi.fn(async () => {}),
  };
  const db = { send: vi.fn(async () => ({ Item: task })) };
  return { db, ports, sendOnce };
}

describe("private Greenhouse POST adapter", () => {
  it("accepts one authenticated synthetic send and reconciles redelivery", async () => {
    const f = fixture();
    expect((await handlePrivateGreenhousePost(event(), f.db, config, f.ports)).statusCode).toBe(204);
    expect((await handlePrivateGreenhousePost(event(), f.db, config, f.ports)).statusCode).toBe(202);
    expect(f.sendOnce).toHaveBeenCalledTimes(1);
    expect(f.ports.writeReceiptCreateOnly).toHaveBeenCalledTimes(1);
    expect(f.ports.attestCreateOnly).toHaveBeenCalledTimes(1);
    expect(f.ports.triggerVerifier).toHaveBeenCalledTimes(1);
  });

  it("rejects a different IAM task, endpoint, or bound task before sending", async () => {
    const f = fixture();
    const wrongTask = event();
    wrongTask.requestContext!.identity!.userArn =
      `arn:aws:sts::123456789012:assumed-role/openapply-reviewed-task/${"b".repeat(32)}`;
    expect((await handlePrivateGreenhousePost(wrongTask, f.db, config, f.ports)).statusCode).toBe(403);
    const wrongEndpoint = event();
    wrongEndpoint.requestContext!.identity!.vpceId = "vpce-bad";
    expect((await handlePrivateGreenhousePost(wrongEndpoint, f.db, config, f.ports)).statusCode)
      .toBe(403);
    f.ports.loadAuthorizedBinding = vi.fn(async () => ({ ...binding,
      taskArn: taskArn.replace(taskId, "b".repeat(32)) }));
    expect((await handlePrivateGreenhousePost(event(), f.db, config, f.ports)).statusCode).toBe(403);
    expect(f.sendOnce).not.toHaveBeenCalled();
  });

  it("rejects malformed or changed intercepted payload before any claim", async () => {
    const f = fixture();
    const malformed = event();
    malformed.body = JSON.stringify({ leaseToken, url: postUrl,
      contentType: "application/x-www-form-urlencoded", bodyBase64: "@@@" });
    expect((await handlePrivateGreenhousePost(malformed, f.db, config, f.ports)).statusCode)
      .toBe(400);
    expect((await handlePrivateGreenhousePost(event("first_name=Invented"), f.db, config,
      f.ports)).statusCode).toBe(403);
    expect(f.ports.claimOneSend).not.toHaveBeenCalled();
    expect(f.sendOnce).not.toHaveBeenCalled();
  });
});

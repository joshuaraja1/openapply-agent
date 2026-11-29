import { describe, expect, it, vi } from "vitest";
import { DescribeTaskDefinitionCommand, DescribeTasksCommand } from "@aws-sdk/client-ecs";
import { newSiteLoginTaskKey, registerSiteLoginTaskKey,
  type SiteLoginIamEvent, type SiteLoginRegistrationConfig }
  from "../src/cloud/site-login-task-registration.js";
import { verifySiteCaptureProof } from "../src/cloud/site-capture-attestation.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const handoffId = "00000000-0000-4000-8000-000000000002";
const taskId = "a".repeat(32);
const clusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed";
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`;
const taskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-site-login:7";
const taskRoleArn = "arn:aws:iam::123456789012:role/openapply-site-login";
const now = 1_800_000_000;
const config: SiteLoginRegistrationConfig = { enabled: true, clusterArn,
  taskDefinitionArn, taskRoleArn, privateVpceId: "vpce-abc123" };

function fixture() {
  const taskKey = newSiteLoginTaskKey();
  const payload = { candidateId, handoffId, siteHost: "jobs.example.com",
    capturePublicKey: taskKey.publicKey, captureNonce: taskKey.nonce };
  const event: SiteLoginIamEvent = { httpMethod: "POST", body: JSON.stringify(payload),
    requestContext: { identity: { vpceId: "vpce-abc123",
      userArn: `arn:aws:sts::123456789012:assumed-role/openapply-site-login/${taskId}` } } };
  const task = { taskArn, clusterArn, taskDefinitionArn,
    lastStatus: "RUNNING", desiredStatus: "RUNNING", tags: [
      { key: "openapply-purpose", value: "site-sign-in" },
      { key: "openapply-candidate-id", value: candidateId },
      { key: "openapply-handoff-id", value: handoffId },
      { key: "openapply-site-host", value: "jobs.example.com" },
    ] };
  const ecs = { send: vi.fn(async (command: unknown) => command instanceof DescribeTaskDefinitionCommand
    ? { taskDefinition: { taskDefinitionArn, taskRoleArn } }
    : { tasks: [task], failures: [] }) };
  const intents = { read: vi.fn(async () => ({ candidateId, handoffId,
    state: "pending", siteHost: "jobs.example.com", createdAtEpoch: now - 1,
    expiresAtEpoch: now + 599 })), bindOwnerTask: vi.fn(async () => {}) };
  const launches = { read: vi.fn(async () => ({ candidateId, handoffId,
    siteHost: "jobs.example.com", state: "started", taskArn,
    expiresAtEpoch: now + 599 })) };
  return { event, task, taskKey, ecs, intents, launches };
}

describe("private site login task key registration", () => {
  it("binds a fresh task-only public key after IAM, ECS, tags and intent agree", async () => {
    const f = fixture();
    await expect(registerSiteLoginTaskKey(f.event, config, f as never, now))
      .resolves.toBe("bound");
    expect(f.ecs.send.mock.calls[0]![0]).toBeInstanceOf(DescribeTasksCommand);
    const describe = f.ecs.send.mock.calls[0]![0] as DescribeTasksCommand;
    expect(describe.input).toEqual({ cluster: clusterArn, tasks: [taskArn], include: ["TAGS"] });
    expect(f.ecs.send.mock.calls[1]![0]).toBeInstanceOf(DescribeTaskDefinitionCommand);
    expect(f.intents.bindOwnerTask).toHaveBeenCalledWith(candidateId,
      handoffId, taskArn, f.taskKey.publicKey, f.taskKey.nonce, now);
    expect(JSON.stringify(f.event)).not.toContain("PRIVATE KEY");
  });

  it("rejects a foreign task, wrong site tag, stopped task and expired intent", async () => {
    const f = fixture();
    f.event.requestContext!.identity!.userArn =
      "arn:aws:sts::123456789012:assumed-role/other-role/" + taskId;
    await expect(registerSiteLoginTaskKey(f.event, config, f as never, now))
      .rejects.toThrow();
    expect(f.ecs.send).not.toHaveBeenCalled();
    f.event.requestContext!.identity!.userArn =
      `arn:aws:sts::123456789012:assumed-role/openapply-site-login/${taskId}`;
    f.task.tags[3]!.value = "other.example.com";
    await expect(registerSiteLoginTaskKey(f.event, config, f as never, now))
      .rejects.toThrow("scope");
    f.task.tags[3]!.value = "jobs.example.com";
    f.task.lastStatus = "STOPPED";
    await expect(registerSiteLoginTaskKey(f.event, config, f as never, now))
      .rejects.toThrow("identity");
    f.task.lastStatus = "RUNNING";
    f.intents.read.mockResolvedValueOnce({ candidateId, handoffId,
      state: "pending", siteHost: "jobs.example.com", createdAtEpoch: now - 601,
      expiresAtEpoch: now });
    await expect(registerSiteLoginTaskKey(f.event, config, f as never, now))
      .rejects.toThrow("handoff");
    expect(f.intents.bindOwnerTask).not.toHaveBeenCalled();
  });

  it("rejects a tagged ECS task that lacks the exact admitted launch row", async () => {
    const f = fixture();
    f.launches.read.mockResolvedValueOnce({ candidateId, handoffId,
      siteHost: "jobs.example.com", state: "reserved", taskArn,
      expiresAtEpoch: now + 599 });
    await expect(registerSiteLoginTaskKey(f.event, config, f as never, now))
      .rejects.toThrow("not admitted");
    expect(f.intents.bindOwnerTask).not.toHaveBeenCalled();
  });

  it("signs an exact capture with a key that never leaves the task", () => {
    const key = newSiteLoginTaskKey();
    const capturedAt = new Date(now * 1000).toISOString();
    const browserState = { cookies: [], origins: [] };
    const signature = key.signCapture({ candidateId, handoffId,
      siteHost: "jobs.example.com", taskArn, capturedAt, browserState });
    expect(() => verifySiteCaptureProof({ taskArn, capturedAt,
      browserState, signature }, { candidateId, handoffId,
      siteHost: "jobs.example.com", taskArn, publicKey: key.publicKey,
      nonce: key.nonce }, new Date(now * 1000))).not.toThrow();
    expect(() => verifySiteCaptureProof({ taskArn, capturedAt,
      browserState, signature }, { candidateId, handoffId,
      siteHost: "other.example.com", taskArn, publicKey: key.publicKey,
      nonce: key.nonce }, new Date(now * 1000))).toThrow("proof");
  });
});

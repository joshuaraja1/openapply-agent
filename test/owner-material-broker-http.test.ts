import { describe, expect, it, vi } from "vitest";
import { handleOwnerMaterialBrokerOperation }
  from "../src/cloud/owner-material-broker-http.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const taskId = "a".repeat(32);
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`;
const config = { taskRoleArn: "arn:aws:iam::123456789012:role/openapply-owner-material",
  clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed",
  privateVpceId: "vpce-a1b2c3" };
const binding = { candidateId, runId, leaseToken, taskArn,
  approvedProfileArtifactId: "44444444-4444-4444-8444-444444444444",
  expiresAtEpoch: 2_000 };
const operation = { kind: "reserve-attempt", candidateId, runId, leaseToken, taskArn };
const event = { httpMethod: "POST", body: JSON.stringify(operation),
  pathParameters: { candidateId, runId }, requestContext: { identity: {
    userArn: `arn:aws:sts::123456789012:assumed-role/openapply-owner-material/${taskId}`,
    vpceId: "vpce-a1b2c3" } } };

describe("private material broker fake-adapter integration", () => {
  it("executes an exact lease-bound operation and returns no-store JSON", async () => {
    const loadCurrentBinding = vi.fn(async () => binding);
    const execute = vi.fn(async () => ({ reserved: true }));
    const result = await handleOwnerMaterialBrokerOperation(event, config,
      { loadCurrentBinding, execute }, 1_999);
    expect(result.statusCode).toBe(200);
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(result.body)).toEqual({ result: { reserved: true } });
    expect(loadCurrentBinding).toHaveBeenCalledWith(candidateId, runId, taskArn);
    expect(execute).toHaveBeenCalledWith(operation);
  });

  it("denies changed IAM caller, stale lease, and unknown operation before execution", async () => {
    const execute = vi.fn(async () => ({}));
    const loadCurrentBinding = vi.fn(async () => binding);
    const ports = { loadCurrentBinding, execute };
    const wrongCaller = { ...event, requestContext: { identity: {
      ...event.requestContext.identity,
      userArn: event.requestContext.identity.userArn.replace(taskId, "b".repeat(32)) } } };
    const stale = { ...event, body: JSON.stringify({ ...operation,
      leaseToken: "55555555-5555-4555-8555-555555555555" }) };
    const unknown = { ...event, body: JSON.stringify({ ...operation, kind: "delete-object" }) };
    expect((await handleOwnerMaterialBrokerOperation(wrongCaller, config, ports, 1_999))
      .statusCode).toBe(403);
    expect((await handleOwnerMaterialBrokerOperation(stale, config, ports, 1_999))
      .statusCode).toBe(403);
    expect((await handleOwnerMaterialBrokerOperation(unknown, config, ports, 1_999))
      .statusCode).toBe(403);
    expect(execute).not.toHaveBeenCalled();
  });
});

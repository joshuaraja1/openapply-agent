import { describe, expect, it, vi } from "vitest";
import { ownerReadTaskEnvironment, runOwnerReadTask, verifyOwnerTaskMetadata }
  from "../src/cloud/owner-read-task-cli.js";

const taskId = "a".repeat(32);
const clusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed";
const definitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-reviewed-owner-read:7";
const env: NodeJS.ProcessEnv = {
  OPENAPPLY_OWNER_TASK_MODE: "greenhouse-read",
  OPENAPPLY_SUBMISSION_MODE: "disabled",
  ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/11111111-1111-4111-8111-111111111111",
  OPENAPPLY_PRIVATE_READ_BASE_URL:
    "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging",
  OPENAPPLY_PRIVATE_READ_ENDPOINT_ID: "vpce-a1b2c3",
  AWS_REGION: "us-east-1",
  OPENAPPLY_OWNER_TASK_DEFINITION_ARN: definitionArn,
  OPENAPPLY_OWNER_CLUSTER_ARN: clusterArn,
  OPENAPPLY_CANDIDATE_ID: "11111111-1111-4111-8111-111111111111",
  OPENAPPLY_RUN_ID: "22222222-2222-4222-8222-222222222222",
  OPENAPPLY_LEASE_TOKEN: "33333333-3333-4333-8333-333333333333",
};
function metadataResponse(target: string, overrides: Record<string, unknown> = {}) {
  const response = new Response(JSON.stringify({
    TaskARN: `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`,
    Family: "openapply-staging-reviewed-owner-read", Revision: "7",
    Cluster: clusterArn, ...overrides,
  }), { status: 200, headers: { "content-type": "application/json" } });
  Object.defineProperty(response, "url", { value: target });
  return response;
}

describe("dedicated owner read entry", () => {
  it("checks exact ECS task identity before requesting posting and embed", async () => {
    const metadataFetch = vi.fn(async (target: string) => metadataResponse(target));
    const read = vi.fn(async (_config: unknown, _scope: unknown, _method: unknown,
      _ports: unknown, resource: string) =>
      Buffer.from(resource === "embed" ? "<form></form>" : "<title>job</title>"));
    const digest = await runOwnerReadTask(env, { metadataFetch: metadataFetch as typeof fetch,
      read: read as never });
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(metadataFetch).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ region: "us-east-1" }),
      expect.objectContaining({ runId: env.OPENAPPLY_RUN_ID }), "GET", undefined, "posting");
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ region: "us-east-1" }),
      expect.objectContaining({ runId: env.OPENAPPLY_RUN_ID }), "GET", undefined, "embed");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("fails before read on wrong cluster, task family, or metadata URL", async () => {
    const read = vi.fn();
    const input = ownerReadTaskEnvironment(env);
    for (const change of [{ Cluster: clusterArn.replace("reviewed", "other") },
      { Family: "browser-worker" }, { TaskARN: "arn:aws:ecs:us-east-1:123456789012:task/other/"
        + taskId }]) {
      await expect(verifyOwnerTaskMetadata(input,
        vi.fn(async (target: string) => metadataResponse(target, change)) as typeof fetch))
        .rejects.toThrow();
    }
    await expect(runOwnerReadTask({ ...env, ECS_CONTAINER_METADATA_URI_V4:
      "http://evil.example/v4/11111111-1111-4111-8111-111111111111" },
    { read: read as never })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it("rejects direct browser mode and missing run identity", () => {
    expect(() => ownerReadTaskEnvironment({ ...env,
      OPENAPPLY_OWNER_TASK_MODE: "greenhouse" })).toThrow();
    expect(() => ownerReadTaskEnvironment({ ...env,
      OPENAPPLY_SUBMISSION_MODE: "enabled" })).toThrow();
    expect(() => ownerReadTaskEnvironment({ ...env,
      OPENAPPLY_LEASE_TOKEN: "missing" })).toThrow();
  });
});

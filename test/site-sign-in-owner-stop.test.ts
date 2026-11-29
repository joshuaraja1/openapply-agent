import { DescribeTasksCommand, StopTaskCommand, type ECSClient } from "@aws-sdk/client-ecs";
import { describe, expect, it, vi } from "vitest";
import { createSiteSignInOwnerStop } from "../src/cloud/site-sign-in-owner-stop.js";

const candidate = "00000000-0000-4000-8000-000000000001";
const cluster = "arn:aws:ecs:us-east-1:123456789012:cluster/openapply-staging";
const definition = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-site-sign-in:1";
const task = "arn:aws:ecs:us-east-1:123456789012:task/openapply-staging/0123456789abcdef0123456789abcdef";
const tags = [{ key: "openapply-candidate-id", value: candidate },
  { key: "openapply-purpose", value: "site-sign-in" }];
function response(lastStatus: string, overrides = {}) {
  return { tasks: [{ taskArn: task, clusterArn: cluster,
    taskDefinitionArn: definition, lastStatus, tags, ...overrides }], failures: [] };
}

describe("exact site sign-in task stop", () => {
  it("stops only the exact tagged task and waits for STOPPED", async () => {
    const send = vi.fn().mockResolvedValueOnce(response("RUNNING"))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(response("STOPPING"))
      .mockResolvedValueOnce(response("STOPPED"));
    const stop = createSiteSignInOwnerStop({ clusterArn: cluster,
      taskDefinitionArn: definition }, { send } as unknown as ECSClient,
    async () => {});
    await stop(candidate, task);
    expect(send.mock.calls.map(call => call[0].constructor)).toEqual([
      DescribeTasksCommand, StopTaskCommand, DescribeTasksCommand, DescribeTasksCommand,
    ]);
    expect(send.mock.calls[1]![0].input).toEqual({ cluster, task,
      reason: "OpenApply site session save or recovery" });
  });

  it("accepts an already stopped exact task without another stop", async () => {
    const send = vi.fn().mockResolvedValue(response("STOPPED"));
    await createSiteSignInOwnerStop({ clusterArn: cluster,
      taskDefinitionArn: definition }, { send } as unknown as ECSClient)(candidate, task);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rejects wrong candidate, task definition, cluster, or missing task", async () => {
    for (const result of [response("RUNNING", { tags: [tags[1]] }),
      response("RUNNING", { taskDefinitionArn: definition.replace(":1", ":2") }),
      { tasks: [], failures: [{ arn: task, reason: "MISSING" }] }]) {
      const send = vi.fn().mockResolvedValue(result);
      const stop = createSiteSignInOwnerStop({ clusterArn: cluster,
        taskDefinitionArn: definition }, { send } as unknown as ECSClient);
      await expect(stop(candidate, task)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
    }
    const send = vi.fn();
    const stop = createSiteSignInOwnerStop({ clusterArn: cluster,
      taskDefinitionArn: definition }, { send } as unknown as ECSClient);
    await expect(stop(candidate, task.replace("openapply-staging", "other-cluster")))
      .rejects.toThrow("cluster differs");
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves uncertain stop pending for the next scheduled pass", async () => {
    const send = vi.fn().mockImplementation(command => command instanceof StopTaskCommand
      ? Promise.resolve({}) : Promise.resolve(response("STOPPING")));
    const stop = createSiteSignInOwnerStop({ clusterArn: cluster,
      taskDefinitionArn: definition }, { send } as unknown as ECSClient,
    async () => {});
    await expect(stop(candidate, task)).rejects.toThrow("pending");
    expect(send).toHaveBeenCalledTimes(22);
  });
});

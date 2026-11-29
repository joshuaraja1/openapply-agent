import { describe, expect, it, vi } from "vitest";
import { OWNER_LEASE_TAG, OWNER_MODE_TAG, OWNER_STOP_AGE_SECONDS,
  stopExpiredOwnerTasks, type OwnerStopPorts, type OwnerTask }
  from "../src/cloud/owner-stop-watchdog.js";

const clusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/openapply-staging";
const taskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-synthetic-owner-runtime:3";
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task/openapply-staging/" + "a".repeat(32);
const nowEpoch = 1_800_000_000;
const lease = "00000000-0000-4000-8000-000000000001";

function fixture(overrides: Partial<OwnerTask> = {}) {
  const task: OwnerTask = { taskArn, clusterArn, taskDefinitionArn,
    createdAt: new Date((nowEpoch - OWNER_STOP_AGE_SECONDS) * 1000),
    lastStatus: "RUNNING", startedBy: lease, tags: [
      { key: OWNER_MODE_TAG, value: "synthetic" },
      { key: OWNER_LEASE_TAG, value: lease }], ...overrides };
  const ports: OwnerStopPorts = {
    listTasks: vi.fn(async () => ({ taskArns: [taskArn] })),
    describeTasks: vi.fn(async () => [task]),
    stopTask: vi.fn(async () => {}),
  };
  return { task, ports };
}

describe("independent synthetic owner task stop watchdog", () => {
  it("stops the exact leased task at the 780-second deadline", async () => {
    const { ports } = fixture();
    expect(await stopExpiredOwnerTasks({ clusterArn, taskDefinitionArn, nowEpoch }, ports))
      .toEqual({ scanned: 1, stopped: 1, malformed: 0 });
    expect(ports.stopTask).toHaveBeenCalledWith(taskArn,
      "OpenApply synthetic owner runtime deadline");
  });

  it("leaves a younger valid lease alone but stops an old family revision", async () => {
    const young = fixture({ createdAt: new Date((nowEpoch - 779) * 1000) });
    expect((await stopExpiredOwnerTasks({ clusterArn, taskDefinitionArn, nowEpoch }, young.ports)).stopped)
      .toBe(0);
    const old = fixture({ taskDefinitionArn: taskDefinitionArn.replace(":3", ":2"),
      createdAt: new Date((nowEpoch - 10) * 1000) });
    expect(await stopExpiredOwnerTasks({ clusterArn, taskDefinitionArn, nowEpoch }, old.ports))
      .toEqual({ scanned: 1, stopped: 1, malformed: 1 });
  });

  it("fails closed on missing or mismatched lease, future clock, or absent creation time", async () => {
    for (const overrides of [
      { tags: [{ key: OWNER_MODE_TAG, value: "synthetic" }] },
      { startedBy: "00000000-0000-4000-8000-000000000002" },
      { createdAt: new Date((nowEpoch + 1) * 1000) },
      { createdAt: undefined },
    ]) {
      const { ports } = fixture(overrides);
      expect(await stopExpiredOwnerTasks({ clusterArn, taskDefinitionArn, nowEpoch }, ports))
        .toEqual({ scanned: 1, stopped: 1, malformed: 1 });
    }
  });

  it("rejects a cross-account definition and a task from another cluster", async () => {
    const { ports } = fixture();
    await expect(stopExpiredOwnerTasks({ clusterArn,
      taskDefinitionArn: taskDefinitionArn.replace("123456789012", "999999999999"), nowEpoch }, ports))
      .rejects.toThrow("Exact synthetic owner");
    ports.listTasks = vi.fn(async () => ({ taskArns: [taskArn.replace("openapply-staging/", "another/")] }));
    await expect(stopExpiredOwnerTasks({ clusterArn, taskDefinitionArn, nowEpoch }, ports))
      .rejects.toThrow("another cluster");
    expect(ports.stopTask).not.toHaveBeenCalled();
  });

  it("requires complete descriptions before any stop", async () => {
    const { ports } = fixture();
    ports.describeTasks = vi.fn(async () => []);
    await expect(stopExpiredOwnerTasks({ clusterArn, taskDefinitionArn, nowEpoch }, ports))
      .rejects.toThrow("incomplete");
    expect(ports.stopTask).not.toHaveBeenCalled();
  });
});

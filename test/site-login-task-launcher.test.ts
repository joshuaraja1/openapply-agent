import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand,
  StopTaskCommand } from "@aws-sdk/client-ecs";
import { GetCommand, TransactGetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoSiteLoginLaunchStore, EcsExactSiteSignInTaskStop,
  launchSiteLoginTask, reconcileSiteLoginSlot,
  stopCandidateSiteLoginTasks,
  type SiteLoginLaunchConfig, type SiteLoginLaunchScope }
  from "../src/cloud/site-login-task-launcher.js";

const scope: SiteLoginLaunchScope = {
  candidateId: "00000000-0000-4000-8000-000000000001",
  handoffId: "00000000-0000-4000-8000-000000000002",
  siteHost: "jobs.example.com",
};
const config: SiteLoginLaunchConfig = { enabled: true,
  clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed",
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-site-login:7",
  subnetId: "subnet-abc123", securityGroupId: "sg-abc123",
  ledgerTable: "openapply-staging-run-ledger",
  siteTable: "openapply-staging-site-sessions" };
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${"a".repeat(32)}`;
const now = 1_800_000_000;

describe("disabled site login ECS launcher", () => {
  it("reserves one exact staging slot with deletion and pending-intent checks", async () => {
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      ? {} : {});
    const store = new DynamoSiteLoginLaunchStore({ send } as never);
    expect(await store.reserve(scope, config, now)).toBe("created");
    const transaction = send.mock.calls[1]![0] as TransactWriteCommand;
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    const items = transaction.input.TransactItems!;
    expect(items[0]?.ConditionCheck?.Key).toEqual({
      pk: `CANDIDATE#${scope.candidateId}`, sk: "DELETED" });
    expect(items[1]?.ConditionCheck?.ConditionExpression)
      .toContain("attribute_not_exists(ownerTaskArn)");
    expect(items[2]?.ConditionCheck?.Key).toEqual({
      pk: `CANDIDATE#${scope.candidateId}`, sk: "SITE#jobs.example.com" });
    expect(items[4]?.Put?.Item).toMatchObject({
      pk: "LAUNCHER#staging", sk: "SITE_LOGIN_SLOT#0",
      candidateId: scope.candidateId, handoffId: scope.handoffId });
  });

  it("runs one private Fargate task with exact tags and no signing secret", async () => {
    const store = { reserve: vi.fn(async () => "created"),
      markStarted: vi.fn(async () => {}), read: vi.fn() };
    const ecs = { send: vi.fn(async (_command: unknown) => ({ failures: [], tasks: [
      { taskArn, clusterArn: config.clusterArn,
        taskDefinitionArn: config.taskDefinitionArn } ] })) };
    expect(await launchSiteLoginTask(scope, config, { store, ecs } as never, now))
      .toEqual({ state: "started", taskArn });
    const command = ecs.send.mock.calls[0]![0] as RunTaskCommand;
    expect(command).toBeInstanceOf(RunTaskCommand);
    expect(command.input).toMatchObject({ count: 1, launchType: "FARGATE",
      cluster: config.clusterArn, taskDefinition: config.taskDefinitionArn,
      networkConfiguration: { awsvpcConfiguration: { assignPublicIp: "DISABLED" } } });
    expect(command.input.tags).toEqual(expect.arrayContaining([
      { key: "openapply-purpose", value: "site-sign-in" },
      { key: "openapply-candidate-id", value: scope.candidateId },
      { key: "openapply-handoff-id", value: scope.handoffId },
      { key: "openapply-site-host", value: scope.siteHost },
    ]));
    expect(JSON.stringify(command.input)).not.toMatch(/PRIVATE KEY|captureNonce|capturePublicKey/i);
    expect(store.markStarted).toHaveBeenCalledWith(scope, taskArn, expect.any(Number));
  });

  it("fences a late task start on deletion and an expired pending intent", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const store = new DynamoSiteLoginLaunchStore({ send } as never);
    await store.markStarted(scope, taskArn, now);
    const items = (send.mock.calls[0]![0] as TransactWriteCommand).input.TransactItems!;
    expect(items[0]?.ConditionCheck?.Key).toEqual({
      pk: `CANDIDATE#${scope.candidateId}`, sk: "DELETED" });
    expect(items[1]?.ConditionCheck?.ConditionExpression).toContain("expiresAtEpoch>:now");
    expect(items[2]?.Update?.ConditionExpression).toContain("expiresAtEpoch>:now");
  });

  it("never relaunches a reserved handoff after an ambiguous response", async () => {
    const store = { reserve: vi.fn(async () => "existing"),
      assertAdmitted: vi.fn(async () => ({ state: "reserved" })) };
    const ecs = { send: vi.fn() };
    expect(await launchSiteLoginTask(scope, config, { store, ecs } as never, now))
      .toEqual({ state: "pending" });
    expect(ecs.send).not.toHaveBeenCalled();
  });

  it("stops a task discovered after a lost RunTask response before freeing its slot", async () => {
    const clientToken = createHash("sha256")
      .update(`site-login:${scope.candidateId}:${scope.handoffId}`).digest("hex");
    const row = { ...scope, state: "reserved", clientToken,
      createdAtEpoch: now, expiresAtEpoch: now + 600 };
    const store = { reserve: vi.fn(async () => "created"),
      readSlot: vi.fn(async () => ({ ...scope, clientToken })),
      read: vi.fn(async () => row), markStopped: vi.fn(async () => {}) };
    let stopped = false;
    const task = { taskArn, clusterArn: config.clusterArn,
      taskDefinitionArn: config.taskDefinitionArn,
      startedBy: clientToken.slice(0, 32),
      lastStatus: "RUNNING", tags: [
        { key: "openapply-purpose", value: "site-sign-in" },
        { key: "openapply-candidate-id", value: scope.candidateId },
        { key: "openapply-handoff-id", value: scope.handoffId },
        { key: "openapply-site-host", value: scope.siteHost },
      ] };
    const ecs = { send: vi.fn(async (command: unknown) => {
      if (command instanceof RunTaskCommand) throw new Error("response lost");
      if (command instanceof ListTasksCommand) return { taskArns: [taskArn] };
      if (command instanceof DescribeTasksCommand) return { tasks: [{ ...task,
        lastStatus: stopped ? "STOPPED" : "RUNNING" }], failures: [] };
      if (command instanceof StopTaskCommand) { stopped = true; return {}; }
      throw new Error("unexpected command");
    }) };
    await expect(launchSiteLoginTask(scope, config, { store, ecs } as never, now))
      .rejects.toThrow("response lost");
    expect(ecs.send.mock.calls.some(call => call[0] instanceof StopTaskCommand)).toBe(true);
    expect(store.markStopped).not.toHaveBeenCalled();
    const replayStore = { ...store, reserve: vi.fn(async () => "existing"),
      assertAdmitted: vi.fn(async () => row) };
    expect(await launchSiteLoginTask(scope, config,
      { store: replayStore, ecs } as never, now))
      .toEqual({ state: "pending" });
    expect(ecs.send.mock.calls.filter(call => call[0] instanceof RunTaskCommand)).toHaveLength(1);
    expect(await reconcileSiteLoginSlot(config, { store, ecs } as never)).toBe("stopped");
    expect(store.markStopped).toHaveBeenCalledWith(scope, clientToken);
  });

  it("rechecks deletion, pending intent, expiry, and slot before returning an existing task", async () => {
    const clientToken = createHash("sha256")
      .update(`site-login:${scope.candidateId}:${scope.handoffId}`).digest("hex");
    const launch = { ...scope, pk: `CANDIDATE#${scope.candidateId}`,
      sk: `SITE_LOGIN_TASK#${scope.handoffId}`, state: "started", clientToken,
      taskArn, createdAtEpoch: now - 100, expiresAtEpoch: now + 500 };
    const occupied = { pk: "LAUNCHER#staging", sk: "SITE_LOGIN_SLOT#0",
      ...scope, clientToken };
    const intent = { ...scope, state: "pending", expiresAtEpoch: now + 500 };
    let deleted: Record<string, unknown> | undefined;
    let currentIntent = intent;
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetCommand) return { Item: launch };
      if (command instanceof TransactGetCommand) return { Responses: [
        { Item: deleted }, { Item: currentIntent }, { Item: launch }, { Item: occupied },
      ] };
      throw new Error("unexpected command");
    });
    const store = new DynamoSiteLoginLaunchStore({ send } as never);
    const ecs = { send: vi.fn() };
    expect(await launchSiteLoginTask(scope, config, { store, ecs } as never, now))
      .toEqual({ state: "started", taskArn });
    deleted = { pk: `CANDIDATE#${scope.candidateId}`, sk: "DELETED" };
    await expect(launchSiteLoginTask(scope, config, { store, ecs } as never, now))
      .rejects.toThrow("handoff unavailable");
    deleted = undefined;
    currentIntent = { ...intent, expiresAtEpoch: now };
    await expect(launchSiteLoginTask(scope, config, { store, ecs } as never, now))
      .rejects.toThrow("handoff unavailable");
    currentIntent = { ...intent, state: "consented" };
    await expect(launchSiteLoginTask(scope, config, { store, ecs } as never, now))
      .rejects.toThrow("handoff unavailable");
    expect(ecs.send).not.toHaveBeenCalled();
  });

  it("blocks deletion on an unbound pending slot even when new launches are disabled", async () => {
    const clientToken = createHash("sha256")
      .update(`site-login:${scope.candidateId}:${scope.handoffId}`).digest("hex");
    const store = { readSlot: vi.fn(async () => ({ ...scope, clientToken })),
      read: vi.fn(async () => ({ ...scope, state: "reserved", clientToken,
        createdAtEpoch: now, expiresAtEpoch: now + 600 })),
      markStopped: vi.fn(async () => {}) };
    const ecs = { send: vi.fn(async (command: unknown) => {
      if (command instanceof ListTasksCommand) return { taskArns: [] };
      throw new Error("unexpected command");
    }) };
    expect(await stopCandidateSiteLoginTasks(scope.candidateId,
      { ...config, enabled: false }, { store, ecs } as never)).toBe("pending");
    expect(store.markStopped).not.toHaveBeenCalled();
    expect(await stopCandidateSiteLoginTasks("00000000-0000-4000-8000-000000000009",
      { ...config, enabled: false }, { store, ecs } as never)).toBe("stopped");
  });

  it("does not interrupt a healthy started sign-in during a routine sweep", async () => {
    const clientToken = createHash("sha256")
      .update(`site-login:${scope.candidateId}:${scope.handoffId}`).digest("hex");
    const store = { readSlot: vi.fn(async () => ({ ...scope, clientToken })),
      read: vi.fn(async () => ({ ...scope, state: "started", clientToken,
        taskArn, createdAtEpoch: now, expiresAtEpoch: now + 600 })),
      markStopped: vi.fn() };
    const ecs = { send: vi.fn() };
    expect(await reconcileSiteLoginSlot(config, { store, ecs } as never,
      { nowEpoch: now + 100 })).toBe("pending");
    expect(ecs.send).not.toHaveBeenCalled();
  });

  it("stops an exact bound task and waits for ECS STOPPED before deletion", async () => {
    const clientToken = createHash("sha256")
      .update(`site-login:${scope.candidateId}:${scope.handoffId}`).digest("hex");
    let stopped = false;
    const ecs = { send: vi.fn(async (command: unknown) => {
      if (command instanceof StopTaskCommand) { stopped = true; return {}; }
      if (command instanceof DescribeTasksCommand) return { failures: [], tasks: [{
        taskArn, clusterArn: config.clusterArn,
        taskDefinitionArn: config.taskDefinitionArn,
        startedBy: clientToken.slice(0, 32),
        lastStatus: stopped ? "STOPPED" : "RUNNING",
        tags: [
          { key: "openapply-purpose", value: "site-sign-in" },
          { key: "openapply-candidate-id", value: scope.candidateId },
          { key: "openapply-handoff-id", value: scope.handoffId },
          { key: "openapply-site-host", value: scope.siteHost },
        ],
      }] };
      throw new Error("unexpected command");
    }) };
    const stop = new EcsExactSiteSignInTaskStop({ ...config, enabled: false }, ecs as never);
    await expect(stop.stopAndWait(scope.candidateId, taskArn)).rejects.toThrow("pending");
    expect(ecs.send.mock.calls.some(call => call[0] instanceof StopTaskCommand)).toBe(true);
    await expect(stop.stopAndWait(scope.candidateId, taskArn)).resolves.toBeUndefined();
  });

  it("refuses to stop a bound task tagged for another candidate", async () => {
    const ecs = { send: vi.fn(async (_command: unknown) => ({ failures: [], tasks: [{
      taskArn, clusterArn: config.clusterArn,
      taskDefinitionArn: config.taskDefinitionArn,
      startedBy: "unrelated", lastStatus: "RUNNING",
      tags: [
        { key: "openapply-purpose", value: "site-sign-in" },
        { key: "openapply-candidate-id", value: "00000000-0000-4000-8000-000000000009" },
        { key: "openapply-handoff-id", value: scope.handoffId },
        { key: "openapply-site-host", value: scope.siteHost },
      ],
    }] })) };
    const stop = new EcsExactSiteSignInTaskStop(config, ecs as never);
    await expect(stop.stopAndWait(scope.candidateId, taskArn))
      .rejects.toThrow("identity changed");
    expect(ecs.send.mock.calls.some(call => call[0] instanceof StopTaskCommand)).toBe(false);
  });
});

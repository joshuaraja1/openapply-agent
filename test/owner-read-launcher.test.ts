import { describe, expect, it, vi } from "vitest";
import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand, StopTaskCommand }
  from "@aws-sdk/client-ecs";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoOwnerReadLaunchStore, launchOwnerReadTask, stopOwnerReadTask,
  stopCandidateOwnerReadTasks, sweepOwnerReadSlot,
  type OwnerReadLaunchConfig, type OwnerReadLaunchScope }
  from "../src/cloud/owner-read-launcher.js";

const scope: OwnerReadLaunchScope = {
  candidateId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  leaseToken: "33333333-3333-4333-8333-333333333333",
  jobKey: `JOB#${"a".repeat(64)}`,
  leadId: "44444444-4444-4444-8444-444444444444",
  consentVersion: 1,
};
const config: OwnerReadLaunchConfig = {
  enabled: true, ledgerTable: "openapply-staging-run-ledger",
  clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed",
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/owner-read:2",
  taskRoleArn: "arn:aws:iam::123456789012:role/owner-read",
  browserTaskDefinitionArn:
    "arn:aws:ecs:us-east-1:123456789012:task-definition/browser:5",
  subnetId: "subnet-a1b2", securityGroupId: "sg-a1b2",
  privateReadBaseUrl: "https://abcdefghij-vpce-a1b2.execute-api.us-east-1.amazonaws.com/staging",
  privateEndpointId: "vpce-a1b2", region: "us-east-1", containerName: "owner-read",
};
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${"a".repeat(32)}`;

function fakeStore() {
  const row = { pk: `CANDIDATE#${scope.candidateId}`, sk: `OWNER_TASK#${scope.runId}`,
    candidateId: scope.candidateId, runId: scope.runId, purpose: "provider-read",
    leaseToken: scope.leaseToken, jobKey: scope.jobKey, leadId: scope.leadId,
    consentVersion: scope.consentVersion,
    state: "reserved", taskDefinitionArn: config.taskDefinitionArn,
    taskRoleArn: config.taskRoleArn, clientToken: "", configHash: "",
    reservedAt: 1_800_000_000, expiresAt: 1_800_000_600 };
  const store = {
    reserve: vi.fn(async () => "created" as const),
    read: vi.fn(async () => row),
    markStarted: vi.fn(async () => {}),
    markStopped: vi.fn(async () => {}),
  };
  return { row, store: store as unknown as DynamoOwnerReadLaunchStore,
    calls: store };
}

describe("owner read launcher", () => {
  it("atomically reserves a per-run row and one staging slot under current run gates", async () => {
    let writes = 0;
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetCommand) return { Item: undefined };
      if (command instanceof TransactWriteCommand) {
        writes++;
        const items = command.input.TransactItems ?? [];
        const keys = items.filter(item => item.ConditionCheck)
          .map(item => item.ConditionCheck?.Key?.sk);
        expect(keys).toEqual(expect.arrayContaining(["DELETED", `RUN#${scope.runId}`,
          `TASK#${scope.runId}`, `CONSENT#${scope.runId}`,
          `DISPATCH#${scope.runId}`, "LEASE",
          `REAL_SUBMISSION_PERMIT#${scope.runId}`, scope.jobKey]));
        expect(items.find(item => item.ConditionCheck?.Key?.sk === scope.jobKey)
          ?.ConditionCheck?.ConditionExpression).toBe("attribute_not_exists(pk)");
        expect(items.some(item => item.Put?.Item?.sk === `OWNER_TASK#${scope.runId}`)).toBe(true);
        expect(items.some(item => item.Put?.Item?.sk === "OWNER_READ_SLOT#0")).toBe(true);
        expect((items.find(item => item.Put?.Item?.sk === `OWNER_TASK#${scope.runId}`)
          ?.Put?.Item as { taskRoleArn: string }).taskRoleArn).toBe(config.taskRoleArn);
        return {};
      }
      throw new Error("Unexpected command");
    });
    const store = new DynamoOwnerReadLaunchStore({ send } as never);
    expect(await store.reserve(scope, config, 1_800_000_000)).toBe("created");
    expect(writes).toBe(1);
  });

  it("fails closed before ECS when disabled or unauthorized", async () => {
    const ecs = { send: vi.fn() };
    const f = fakeStore();
    await expect(launchOwnerReadTask(scope, { ...config, enabled: false }, {
      store: f.store, ecs: ecs as never, authorize: async () => true,
    }, 1_800_000_000)).rejects.toThrow();
    await expect(launchOwnerReadTask(scope, config, { store: f.store,
      ecs: ecs as never, authorize: async () => false,
    }, 1_800_000_000)).rejects.toThrow();
    expect(ecs.send).not.toHaveBeenCalled();
  });

  it("keeps ambiguous RunTask reservation for deterministic retry", async () => {
    const row = { pk: `CANDIDATE#${scope.candidateId}`, sk: `OWNER_TASK#${scope.runId}`,
      candidateId: scope.candidateId, runId: scope.runId, purpose: "provider-read",
      leaseToken: scope.leaseToken, jobKey: scope.jobKey, leadId: scope.leadId,
      consentVersion: scope.consentVersion,
      state: "reserved", taskDefinitionArn: config.taskDefinitionArn,
      taskRoleArn: config.taskRoleArn, reservedAt: 1_800_000_000,
      expiresAt: 1_800_000_600, clientToken: "", configHash: "" };
    const db = { send: vi.fn(async (command: unknown) => {
      if (command instanceof GetCommand) return { Item: row.clientToken ? row : undefined };
      if (command instanceof TransactWriteCommand) {
        const item = command.input.TransactItems?.find(x => x.Put?.Item?.sk === row.sk)?.Put?.Item;
        if (item) Object.assign(row, item);
        return {};
      }
      throw new Error("Unexpected command");
    }) };
    const store = new DynamoOwnerReadLaunchStore(db as never);
    const ecs = { send: vi.fn(async (command: unknown) => {
      expect(command).toBeInstanceOf(RunTaskCommand);
      const input = (command as RunTaskCommand).input;
      expect(input.taskDefinition).toBe(config.taskDefinitionArn);
      expect(input.overrides?.taskRoleArn).toBe(config.taskRoleArn);
      expect(input.networkConfiguration?.awsvpcConfiguration?.assignPublicIp).toBe("DISABLED");
      return { failures: [{ reason: "synthetic" }] };
    }) };
    const ports = { store, ecs: ecs as never, authorize: async () => true };
    await expect(launchOwnerReadTask(scope, config, ports, 1_800_000_000)).rejects.toThrow();
    const firstToken = (ecs.send.mock.calls[0]?.[0] as RunTaskCommand).input.clientToken;
    await expect(launchOwnerReadTask(scope, config, ports, 1_800_000_001)).rejects.toThrow();
    expect((ecs.send.mock.calls[1]?.[0] as RunTaskCommand).input.clientToken).toBe(firstToken);
    expect(row.state).toBe("reserved");
    expect(row.clientToken).toBe(firstToken);
  });

  it("stops the exact ECS task when authorization changes after RunTask", async () => {
    const store = fakeStore();
    const hash = await import("node:crypto").then(({ createHash }) => createHash("sha256")
      .update(JSON.stringify({ cluster: config.clusterArn, definition: config.taskDefinitionArn,
        role: config.taskRoleArn, browserDefinition: config.browserTaskDefinitionArn,
        subnet: config.subnetId, securityGroup: config.securityGroupId,
        endpoint: config.privateReadBaseUrl, endpointId: config.privateEndpointId,
        region: config.region })).digest("hex"));
    store.row.clientToken = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(`owner-read:${scope.candidateId}:${scope.runId}`).digest("hex"));
    store.row.configHash = hash;
    store.calls.markStarted.mockRejectedValueOnce(new Error("revoked"));
    const ecs = { send: vi.fn(async (command: unknown) => command instanceof RunTaskCommand
      ? { tasks: [{ taskArn }] } : {}) };
    await expect(launchOwnerReadTask(scope, config, { store: store.store,
      ecs: ecs as never, authorize: async () => true }, 1_800_000_000)).rejects.toThrow("revoked");
    expect(ecs.send.mock.calls.some(([command]) => command instanceof StopTaskCommand)).toBe(true);
  });

  it("stops a revoked task and frees the slot only after STOPPED", async () => {
    const f = fakeStore();
    f.row.clientToken = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(`owner-read:${scope.candidateId}:${scope.runId}`).digest("hex"));
    f.row.configHash = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(JSON.stringify({ cluster: config.clusterArn,
        definition: config.taskDefinitionArn, role: config.taskRoleArn,
        browserDefinition: config.browserTaskDefinitionArn, subnet: config.subnetId,
        securityGroup: config.securityGroupId, endpoint: config.privateReadBaseUrl,
        endpointId: config.privateEndpointId, region: config.region })).digest("hex"));
    f.calls.markStarted.mockRejectedValue(new Error("consent revoked"));
    let stopped = false;
    const ecs = { send: vi.fn(async (command: unknown) => {
      if (command instanceof ListTasksCommand) return { taskArns: [taskArn] };
      if (command instanceof DescribeTasksCommand) return { tasks: [{ taskArn,
        lastStatus: stopped ? "STOPPED" : "RUNNING" }] };
      if (command instanceof StopTaskCommand) { stopped = true; return {}; }
      throw new Error("Unexpected ECS command");
    }) };
    const ports = { store: f.store, ecs: ecs as never };
    expect(await stopOwnerReadTask(scope, { ...config, enabled: false }, ports,
      1_800_000_001)).toBe("stopping");
    expect(f.calls.markStopped).not.toHaveBeenCalled();
    expect(await stopOwnerReadTask(scope, { ...config, enabled: false }, ports,
      1_800_000_002)).toBe("stopped");
    expect(f.calls.markStopped).toHaveBeenCalledOnce();
  });

  it("sweeps a revoked reservation while launch is disabled and keeps its slot fenced", async () => {
    const f = fakeStore();
    f.row.clientToken = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(`owner-read:${scope.candidateId}:${scope.runId}`).digest("hex"));
    f.row.configHash = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(JSON.stringify({ cluster: config.clusterArn,
        definition: config.taskDefinitionArn, role: config.taskRoleArn,
        browserDefinition: config.browserTaskDefinitionArn, subnet: config.subnetId,
        securityGroup: config.securityGroupId, endpoint: config.privateReadBaseUrl,
        endpointId: config.privateEndpointId, region: config.region })).digest("hex"));
    const readSlot = vi.fn(async () => scope);
    (f.store as unknown as { readSlot: typeof readSlot }).readSlot = readSlot;
    const ecs = { send: vi.fn(async (command: unknown) => {
      if (command instanceof ListTasksCommand) return { taskArns: [taskArn] };
      if (command instanceof DescribeTasksCommand) return { tasks: [{ taskArn,
        lastStatus: "RUNNING" }] };
      if (command instanceof StopTaskCommand) return {};
      throw new Error("Unexpected ECS command");
    }) };
    const outcome = await sweepOwnerReadSlot({ ...config, enabled: false }, {
      store: f.store, ecs: ecs as never, authorize: async () => false,
    }, 1_800_000_100);
    expect(outcome).toBe("stopping");
    expect(f.calls.markStopped).not.toHaveBeenCalled();
    expect(ecs.send.mock.calls.some(([command]) => command instanceof StopTaskCommand)).toBe(true);
  });

  it("ignores 101 stopped tombstones but blocks deletion on the indexed active task", async () => {
    const f = fakeStore();
    const rows = new Map<string, Record<string, unknown>>();
    for (let index = 0; index < 101; index++) {
      rows.set(`OWNER_TASK#historical-${index}`, { state: "stopped" });
    }
    f.row.clientToken = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(`owner-read:${scope.candidateId}:${scope.runId}`).digest("hex"));
    f.row.configHash = await import("node:crypto").then(({ createHash }) =>
      createHash("sha256").update(JSON.stringify({ cluster: config.clusterArn,
        definition: config.taskDefinitionArn, role: config.taskRoleArn,
        browserDefinition: config.browserTaskDefinitionArn, subnet: config.subnetId,
        securityGroup: config.securityGroupId, endpoint: config.privateReadBaseUrl,
        endpointId: config.privateEndpointId, region: config.region })).digest("hex"));
    rows.set(`OWNER_TASK#${scope.runId}`, f.row);
    const slotRow = { pk: "LAUNCHER#staging", sk: "OWNER_READ_SLOT#0",
      ...scope, clientToken: f.row.clientToken };
    const db = { send: vi.fn(async (command: unknown) => {
      if (command instanceof GetCommand) {
        const key = command.input.Key as { pk: string; sk: string };
        return { Item: key.pk === "LAUNCHER#staging" ? slotRow : rows.get(key.sk) };
      }
      if (command instanceof TransactWriteCommand) return {};
      throw new Error("Historical scan forbidden");
    }) };
    const store = new DynamoOwnerReadLaunchStore(db as never);
    const ecs = { send: vi.fn(async (command: unknown) => {
      if (command instanceof ListTasksCommand) return { taskArns: [taskArn] };
      if (command instanceof DescribeTasksCommand) return { tasks: [{ taskArn,
        lastStatus: "RUNNING" }] };
      if (command instanceof StopTaskCommand) return {};
      throw new Error("Unexpected ECS command");
    }) };
    expect(rows.size).toBe(102);
    expect(await stopCandidateOwnerReadTasks(scope.candidateId, config,
      { store, ecs: ecs as never }, 1_800_000_100)).toBe("pending");
    expect(db.send.mock.calls.every(([command]) => command instanceof GetCommand
      || command instanceof TransactWriteCommand)).toBe(true);
    expect(db.send.mock.calls.filter(([command]) => command instanceof GetCommand))
      .toHaveLength(3);
    expect(rows.size).toBe(102);
  });

  it("fails closed when the active slot and exact owner row differ", async () => {
    const f = fakeStore();
    const readSlot = vi.fn(async () => ({ ...scope, clientToken: "a".repeat(64) }));
    (f.store as unknown as { readSlot: typeof readSlot }).readSlot = readSlot;
    const ecs = { send: vi.fn() };
    await expect(stopCandidateOwnerReadTasks(scope.candidateId, config,
      { store: f.store, ecs: ecs as never }, 1_800_000_100)).rejects.toThrow(
      "Owner read active slot differs from run row");
    expect(ecs.send).not.toHaveBeenCalled();
  });
});

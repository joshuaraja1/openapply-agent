import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand, StopTaskCommand, type ECSClient } from "@aws-sdk/client-ecs";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoFargateLaunchStore, launchQueuedFargateRun, stopCandidateFargateTask,
  stopFargateRun, sweepFargateSlot,
  type FargateLaunchConfig } from "../src/cloud/fargate-launcher.js";

const candidateId = "19c886c7-3d13-4a16-92fa-7c84d862a9de";
const runId = "9d24cb92-32e1-4e84-9420-ef436f42abf8";
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task/openapply-staging-browser/1234";
const config: FargateLaunchConfig = {
  enabled: true, environment: "staging",
  clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/openapply-staging-browser",
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-queue:1",
  taskRoleArn: "arn:aws:iam::123456789012:role/openapply-staging-browser-task",
  subnets: ["subnet-a0123456"], securityGroupId: "sg-a0123456",
  containerName: "browser-worker",
  queueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/openapply-staging-application.fifo",
  ledgerTable: "openapply-staging-run-ledger",
};

function harness() {
  let row: Record<string, unknown> | undefined;
  let slot = false;
  const store = {
    read: vi.fn(async () => row),
    readActiveSlot: vi.fn(async () => slot && row ? {
      candidateId, runId, clientToken: row.clientToken, reservedAt: row.reservedAt,
    } : undefined),
    readActiveSlots: vi.fn(async () => slot && row ? [{
      index: 0, candidateId, runId, clientToken: row.clientToken, reservedAt: row.reservedAt,
    }] : []),
    listCandidateTasks: vi.fn(async () => row ? [row] : []),
    reserve: vi.fn(async (fresh: Record<string, unknown>) => {
      if (row?.state === "stopped") {
        if (Number(row.generation) >= 2) return "existing";
        if (slot) return "busy";
        const generation = Number(row.generation) + 1;
        row = { ...fresh, generation,
          clientToken: createHash("sha256")
            .update(`${candidateId}:${runId}:${generation}`).digest("hex") };
        slot = true;
        return "created";
      }
      if (row) return "existing";
      if (slot) return "busy";
      row = { ...fresh };
      slot = true;
      return "created";
    }),
    markStarted: vi.fn(async (_row: unknown, arn: string) => {
      row = { ...row, taskArn: arn, state: "started" };
    }),
    markStopped: vi.fn(async () => {
      row = { ...row, state: "stopped" };
      delete row.capability;
      slot = false;
    }),
    markUnlaunched: vi.fn(async () => {
      row = { ...row, state: "stopped" };
      delete row.capability;
      slot = false;
    }),
  } as unknown as DynamoFargateLaunchStore;
  const sends: (RunTaskCommand | StopTaskCommand | DescribeTasksCommand | ListTasksCommand)[] = [];
  let fail = false;
  let stopped = false;
  let emptyDiscovery = false;
  const ecs = { send: vi.fn(async (command: RunTaskCommand | StopTaskCommand | DescribeTasksCommand | ListTasksCommand) => {
    sends.push(command);
    if (command instanceof RunTaskCommand) {
      if (fail) throw new Error("ambiguous timeout");
      return { tasks: [{ taskArn }] };
    }
    if (command instanceof DescribeTasksCommand) {
      return { tasks: [{ taskArn, lastStatus: stopped ? "STOPPED" : "RUNNING" }] };
    }
    if (command instanceof ListTasksCommand) return { taskArns: emptyDiscovery ? [] : [taskArn] };
    return { task: { taskArn } };
  }) } as unknown as Pick<ECSClient, "send">;
  return { store, ecs, sends, setFail(value: boolean) { fail = value; },
    setEmptyDiscovery(value: boolean) { emptyDiscovery = value; },
    setStopped(value: boolean) { stopped = value; },
    get row() { return row; } };
}

describe("bounded Fargate run launch", () => {
  it("reads the durable per-seeker task lock before dispatching another run", async () => {
    const secondRun = "cbc6b581-287c-42f5-b56c-a4ee75eb4196";
    const db = { send: vi.fn(async (command: GetCommand) => {
      expect(command).toBeInstanceOf(GetCommand);
      expect(command.input.Key).toEqual({ pk: `CANDIDATE#${candidateId}`, sk: "ACTIVE_TASK" });
      expect(command.input.ConsistentRead).toBe(true);
      return { Item: { pk: `CANDIDATE#${candidateId}`, sk: "ACTIVE_TASK",
        runId, clientToken: "a".repeat(64) } };
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    expect(await store.hasAnotherActiveTask(candidateId, secondRun)).toBe(true);
    expect(await store.hasAnotherActiveTask(candidateId, runId)).toBe(false);
  });

  it("holds queued runs while a stopped task's candidate lease is still active", async () => {
    const now = 1_800_000_000;
    let expiry = now + 60;
    const db = { send: vi.fn(async (command: GetCommand) => {
      const key = command.input.Key as { pk: string; sk: string };
      expect(command.input.ConsistentRead).toBe(true);
      return { Item: key.sk === "LEASE" ? { ...key, ownerToken: runId,
        runId, expiresAt: expiry } : undefined };
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    expect(await store.hasAnotherActiveTask(candidateId, runId, now)).toBe(true);
    expiry = now;
    expect(await store.hasAnotherActiveTask(candidateId, runId, now)).toBe(false);
  });

  it("leaves a fresh reservation busy when the atomic lease fence fails", async () => {
    const row = { pk: `CANDIDATE#${candidateId}`, sk: `TASK#${runId}`,
      candidateId, runId, state: "reserved" as const, generation: 0, slotIndex: 0,
      capability: "scoped-test-capability", clientToken: "a".repeat(64),
      configHash: "b".repeat(64), reservedAt: 1_800_000_000 };
    const db = { send: vi.fn(async (command: GetCommand | TransactWriteCommand) => {
      if (command instanceof GetCommand) return {};
      const items = command.input.TransactItems ?? [];
      expect(items[4]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: "LEASE" });
      const error = new Error("candidate lease is active");
      error.name = "TransactionCanceledException";
      throw error;
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    expect(await store.reserve(row, 1)).toBe("busy");
    expect(db.send).toHaveBeenCalledTimes(3); // read, rejected transaction, read
  });

  it("releases only the matching nonzero slot and job-seeker lock after STOPPED", async () => {
    const row = { pk: `CANDIDATE#${candidateId}`, sk: `TASK#${runId}`,
      candidateId, runId, state: "started" as const, generation: 0,
      clientToken: "a".repeat(64), configHash: "b".repeat(64),
      reservedAt: 1_800_000_000, taskArn, slotIndex: 1 };
    const db = { send: vi.fn(async (command: TransactWriteCommand) => {
      expect(command).toBeInstanceOf(TransactWriteCommand);
      const entries = command.input.TransactItems ?? [];
      expect(entries[1]?.Delete?.Key).toEqual({ pk: "LAUNCHER#staging", sk: "SLOT#1" });
      expect(entries[2]?.Delete?.Key).toEqual({
        pk: `CANDIDATE#${candidateId}`, sk: "ACTIVE_TASK" });
      expect(entries[1]?.Delete?.ConditionExpression).toContain("clientToken=:token");
      expect(entries[2]?.Delete?.ConditionExpression).toContain("clientToken=:token");
      return {};
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    await store.markStopped(row);
  });

  it("reserves separate durable slots for concurrent seekers and stops at the configured ceiling", async () => {
    const occupied = new Set<number>();
    const activeCandidates = new Set<string>();
    const rows = new Map<string, Record<string, unknown>>();
    const db = { send: vi.fn(async (command: GetCommand | TransactWriteCommand) => {
      if (command instanceof GetCommand) {
        const key = command.input.Key as { pk: string; sk: string };
        return { Item: rows.get(`${key.pk}:${key.sk}`) };
      }
      const items = command.input.TransactItems ?? [];
      const slot = items[2]?.Put?.Item as { pk: string; sk: string } | undefined;
      if (!slot) throw new Error("Missing slot reservation");
      const index = Number(slot.sk.slice("SLOT#".length));
      const row = items[1]?.Put?.Item as Record<string, unknown>;
      expect(items[4]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: "LEASE" });
      expect(items[4]?.ConditionCheck?.ConditionExpression).toContain("expiresAt<=:now");
      if (occupied.has(index) || activeCandidates.has(String(row.candidateId))) {
        const error = new Error("slot occupied");
        error.name = "TransactionCanceledException";
        throw error;
      }
      occupied.add(index);
      expect(items[3]?.Put?.Item).toMatchObject({
        pk: row.pk, sk: "ACTIVE_TASK", runId: row.runId });
      activeCandidates.add(String(row.candidateId));
      rows.set(`${row.pk}:${row.sk}`, row);
      return {};
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    const ids = [candidateId, "aa77d7c8-a697-4f49-932b-aa6ca45a4054",
      "8f7c65a6-cb5c-4eeb-8f8e-879f83204462"];
    const makeRow = (id: string) => ({
      pk: `CANDIDATE#${id}`, sk: `TASK#${runId}`, candidateId: id, runId,
      clientToken: "a".repeat(64), configHash: "b".repeat(64),
      reservedAt: 1_800_000_000, state: "reserved" as const, generation: 0,
      slotIndex: 0,
    });
    expect(await Promise.all(ids.map(id => store.reserve(makeRow(id), 2))))
      .toEqual(["created", "created", "busy"]);
    expect(occupied).toEqual(new Set([0, 1]));
    expect((await store.read(ids[1]!, runId))?.slotIndex).toBe(1);
    expect(await store.reserve(makeRow(ids[0]!), 2)).toBe("existing");
    const anotherRun = "cbc6b581-287c-42f5-b56c-a4ee75eb4196";
    expect(await store.reserve({ ...makeRow(ids[0]!), runId: anotherRun,
      sk: `TASK#${anotherRun}` }, 2)).toBe("busy");
  });

  it("publishes a retryable row only in the same transaction that frees its old slot", async () => {
    let slotHeld = true;
    let taskState = "started";
    let dispatchState = "launched";
    let sawRace = false;
    const row = { pk: `CANDIDATE#${candidateId}`, sk: `TASK#${runId}`,
      candidateId, runId, state: "started" as const, generation: 0,
      clientToken: "a".repeat(64), configHash: "b".repeat(64),
      reservedAt: 1_800_000_000, taskArn, slotIndex: 0 };
    const envelope = { version: 1 as const, candidateId, runId, kind: "apply" as const,
      scheduledAt: "2026-11-26T20:00:00.000Z" };
    const { encodeCloudRunEnvelope } = await import("../src/cloud/run-envelope.js");
    const encoded = encodeCloudRunEnvelope(envelope);
    const db = { send: vi.fn(async (command: GetCommand | TransactWriteCommand) => {
      if (command instanceof GetCommand) return { Item: {
        pk: `CANDIDATE#${candidateId}`, sk: `DISPATCH#${runId}`,
        candidateId, runId, state: dispatchState, ...encoded,
        createdAt: envelope.scheduledAt } };
      const items = command.input.TransactItems ?? [];
      expect(items).toHaveLength(4);
      expect(items[1]?.Delete?.Key).toEqual({ pk: "LAUNCHER#staging", sk: "SLOT#0" });
      expect(items[2]?.Delete?.Key).toEqual({
        pk: `CANDIDATE#${candidateId}`, sk: "ACTIVE_TASK" });
      expect(items[3]?.Update?.Key).toEqual({
        pk: `CANDIDATE#${candidateId}`, sk: `DISPATCH#${runId}` });
      // A concurrent controller can observe only the pre-commit state here.
      sawRace = dispatchState === "queued" && taskState === "started";
      expect(slotHeld).toBe(true);
      expect(dispatchState).toBe("launched");
      taskState = "stopped";
      slotHeld = false;
      dispatchState = "queued";
      return {};
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    await store.markStopped(row, true);
    expect(sawRace).toBe(false);
    expect({ slotHeld, taskState, dispatchState }).toEqual({
      slotHeld: false, taskState: "stopped", dispatchState: "queued" });
  });
  it("reserves a fresh ECS token only after an observed stopped task", async () => {
    const oldToken = "a".repeat(64);
    let row: Record<string, unknown> = {
      pk: `CANDIDATE#${candidateId}`, sk: `TASK#${runId}`,
      candidateId, runId, state: "stopped", generation: 0,
      clientToken: oldToken, configHash: "b".repeat(64), reservedAt: 1_800_000_000,
    };
    const sent: unknown[] = [];
    const db = { send: vi.fn(async (command: GetCommand | TransactWriteCommand) => {
      sent.push(command);
      if (command instanceof GetCommand) return { Item: row };
      if (command instanceof TransactWriteCommand) {
        const entries = command.input.TransactItems ?? [];
        expect(entries[0]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: "DELETED" });
        expect(entries[4]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: "LEASE" });
        expect(entries[1]?.Update?.ConditionExpression).toContain("#state=:stopped");
        const values = entries[1]?.Update?.ExpressionAttributeValues as Record<string, unknown>;
        expect(values[":oldToken"]).toBe(oldToken);
        expect(values[":newToken"]).not.toBe(oldToken);
        row = { ...row, state: "reserved", capability: "new-capability",
          clientToken: values[":newToken"], generation: values[":generation"],
          reservedAt: values[":time"] };
        return {};
      }
      throw new Error("Unexpected Dynamo command");
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    const result = await store.reserve({ ...row, state: "reserved", capability: "new-capability",
      reservedAt: 1_800_000_030 } as Parameters<DynamoFargateLaunchStore["reserve"]>[0]);
    expect(result).toBe("created");
    expect(row.generation).toBe(1);
    expect(row.clientToken).not.toBe(oldToken);
    expect(sent.some(command => command instanceof TransactWriteCommand)).toBe(true);
  });
  it("leaves a stopped run queued when another candidate owns the slot", async () => {
    const old = { pk: `CANDIDATE#${candidateId}`, sk: `TASK#${runId}`,
      candidateId, runId, state: "stopped" as const, generation: 0,
      clientToken: "a".repeat(64), configHash: "b".repeat(64),
      reservedAt: 1_800_000_000 };
    const db = { send: vi.fn(async (command: GetCommand | TransactWriteCommand) => {
      if (command instanceof GetCommand) return { Item: old };
      const error = new Error("another candidate holds the slot");
      error.name = "TransactionCanceledException";
      throw error;
    }) };
    const store = new DynamoFargateLaunchStore(
      db as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger");
    const retry = { ...old, state: "reserved", capability: "new-capability" } as
      Parameters<DynamoFargateLaunchStore["reserve"]>[0];
    expect(await store.reserve(retry)).toBe("busy");
  });
  it("is disabled by default before touching any port", async () => {
    const h = harness();
    await expect(launchQueuedFargateRun(candidateId, runId,
      { ...config, enabled: false }, { ...h, signingKey: Buffer.alloc(32),
        authorize: vi.fn() })).rejects.toThrow("disabled");
    expect(h.sends).toHaveLength(0);
  });

  it("requires durable authorization before reserving a paid task", async () => {
    const h = harness();
    await expect(launchQueuedFargateRun(candidateId, runId, config,
      { ...h, signingKey: Buffer.alloc(32), authorize: async () => false }))
      .rejects.toThrow("unauthorized");
    expect(h.sends).toHaveLength(0);
    expect(h.row).toBeUndefined();
  });

  it("rejects a valid legacy real-submission task before authorization or ECS launch", async () => {
    const h = harness();
    const reviewedArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
    const reviewedRole = "arn:aws:iam::123456789012:role/openapply-staging-reviewed-greenhouse";
    const reviewed = { ...config, realSubmission: { taskDefinitionArn: reviewedArn,
      taskRoleArn: reviewedRole, runId,
      subnets: ["subnet-b0123456"], securityGroupId: "sg-b0123456" } };
    const authorize = vi.fn(async () => true);
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize };
    await expect(launchQueuedFargateRun(candidateId, runId, reviewed, ports, 1_800_000_000))
      .rejects.toThrow("Legacy real submission launch is disabled");
    expect(authorize).not.toHaveBeenCalled();
    expect(h.row).toBeUndefined();
    expect(h.sends).toHaveLength(0);
  });

  it("refuses reviewed runs wired to the preview NAT network", async () => {
    const h = harness();
    const trusted = { taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7",
      taskRoleArn: "arn:aws:iam::123456789012:role/openapply-staging-reviewed-greenhouse",
      runId, subnets: ["subnet-b0123456"], securityGroupId: "sg-b0123456" };
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    await expect(launchQueuedFargateRun(candidateId, runId,
      { ...config, realSubmission: { ...trusted, subnets: config.subnets } }, ports))
      .rejects.toThrow("Invalid real submission task configuration");
    await expect(launchQueuedFargateRun(candidateId, runId,
      { ...config, realSubmission: { ...trusted, securityGroupId: config.securityGroupId } }, ports))
      .rejects.toThrow("Invalid real submission task configuration");
    expect(h.sends).toHaveLength(0);
  });

  it("starts at most one task when two candidates race for the durable slot", async () => {
    const secondCandidate = "aa77d7c8-a697-4f49-932b-aa6ca45a4054";
    const secondRun = "cb28a037-a184-4ccc-9c4c-6ec44c496a4d";
    const rows = new Map<string, Record<string, unknown>>();
    let slotHeld = false;
    const store = {
      reserve: vi.fn(async (row: Record<string, unknown>) => {
        if (slotHeld) return "busy";
        slotHeld = true;
        rows.set(`${row.candidateId}:${row.runId}`, row);
        return "created";
      }),
      read: vi.fn(async (candidate: string, run: string) => rows.get(`${candidate}:${run}`)),
      markStarted: vi.fn(async () => {}),
    } as unknown as DynamoFargateLaunchStore;
    const ecs = { send: vi.fn(async (command: RunTaskCommand) => ({
      tasks: [{ taskArn: `${taskArn}-${command.input.startedBy}` }],
    })) } as unknown as Pick<ECSClient, "send">;
    const ports = { store, ecs, signingKey: Buffer.alloc(32, 7),
      authorize: async () => true };
    const results = await Promise.all([
      launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000),
      launchQueuedFargateRun(secondCandidate, secondRun, config, ports, 1_800_000_000),
    ]);
    expect(results.sort()).toEqual(["capacity_busy", "started"]);
    expect(ecs.send).toHaveBeenCalledTimes(1);
    expect((ecs.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toBeInstanceOf(RunTaskCommand);
  });

  it("retries an ambiguous ECS response with identical parameters and token", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    h.setFail(true);
    await expect(launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000))
      .rejects.toThrow("ambiguous timeout");
    h.setFail(false);
    expect(await launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_020))
      .toBe("started");
    const [first, second] = h.sends as RunTaskCommand[];
    expect(first!.input).toEqual(second!.input);
    expect(first!.input.clientToken).toHaveLength(64);
    expect(first!.input.count).toBe(1);
    expect(first!.input.overrides?.containerOverrides?.[0]?.environment)
      .toContainEqual({ name: "OPENAPPLY_SUBMISSION_MODE", value: "disabled" });
  });

  it("fails closed after the reservation retry window", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    h.setFail(true);
    await expect(launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000))
      .rejects.toThrow();
    h.setFail(false);
    await expect(launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_001_201))
      .rejects.toThrow("needs reconciliation");
    expect(h.sends).toHaveLength(1);
  });

  it("keeps the slot until STOPPED and retries with a fresh ECS token", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    await launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000);
    expect(await stopFargateRun(candidateId, runId, config, h)).toBe("stopping");
    expect(h.row?.state).toBe("started");
    expect(h.sends.some(command => command instanceof StopTaskCommand)).toBe(true);
    h.setStopped(true);
    expect(await stopFargateRun(candidateId, runId, config, h)).toBe("stopped");
    expect(h.row?.state).toBe("stopped");
    const firstRun = h.sends.find(command => command instanceof RunTaskCommand);
    const firstToken = (firstRun as RunTaskCommand).input.clientToken;
    expect(await launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_030))
      .toBe("started");
    const retryTask = h.sends.filter(command => command instanceof RunTaskCommand)[1] as RunTaskCommand;
    expect(retryTask.input.clientToken).not.toBe(firstToken);
    expect(h.row?.generation).toBe(1);
  });

  it("candidate deletion waits for ECS STOPPED acknowledgement", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    await launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000);
    expect(await stopCandidateFargateTask(candidateId, config, h)).toBe("stopping");
    expect(h.row?.state).toBe("started");
    h.setStopped(true);
    expect(await stopCandidateFargateTask(candidateId, config, h)).toBe("stopped");
    expect(h.row?.state).toBe("stopped");
  });

  it("sweeper stops a task at 15 minutes and releases slot only after STOPPED", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    await launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000);
    expect(await sweepFargateSlot(config, h, 1_800_000_899)).toBe("waiting");
    expect(await sweepFargateSlot(config, h, 1_800_000_900)).toBe("stopping");
    h.setStopped(true);
    expect(await sweepFargateSlot(config, h, 1_800_000_910)).toBe("stopped");
    expect(await sweepFargateSlot(config, h, 1_800_000_920)).toBe("idle");
  });

  it("stops only a paused preview and waits for ECS before releasing its slot", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    await launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000);
    const shouldPausePreview = vi.fn(async () => true);
    const onStopped = vi.fn(async () => true);
    const sweep = { ...h, shouldPausePreview, onStopped };
    expect(await sweepFargateSlot(config, sweep, 1_800_000_020)).toBe("stopping");
    expect(shouldPausePreview).toHaveBeenCalledWith(candidateId, runId);
    expect(onStopped).not.toHaveBeenCalled();
    expect(await h.store.readActiveSlot()).toBeDefined();
    h.setStopped(true);
    expect(await sweepFargateSlot(config, sweep, 1_800_000_030)).toBe("stopped");
    expect(onStopped).toHaveBeenCalledWith(candidateId, runId, 0);
    expect(await h.store.readActiveSlot()).toBeUndefined();
  });

  it("retains the slot if stopped-task reconciliation fails transiently", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    await launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000);
    h.setStopped(true);
    const onStopped = vi.fn()
      .mockRejectedValueOnce(new Error("Dynamo unavailable"))
      .mockResolvedValueOnce(undefined);
    await expect(sweepFargateSlot(config, { ...h, onStopped }, 1_800_000_020))
      .rejects.toThrow("Dynamo unavailable");
    expect(h.row?.state).toBe("started");
    expect(await h.store.readActiveSlot()).toBeDefined();
    expect(await sweepFargateSlot(config, { ...h, onStopped }, 1_800_000_030))
      .toBe("stopped");
    expect(onStopped).toHaveBeenCalledTimes(2);
    expect(await h.store.readActiveSlot()).toBeUndefined();
  });

  it("reconciles an old ambiguous launch only when the cluster has no active tasks", async () => {
    const h = harness();
    const ports = { ...h, signingKey: Buffer.alloc(32, 7), authorize: async () => true };
    h.setFail(true);
    await expect(launchQueuedFargateRun(candidateId, runId, config, ports, 1_800_000_000))
      .rejects.toThrow("ambiguous timeout");
    h.setEmptyDiscovery(true);
    expect(await sweepFargateSlot(config, h, 1_800_001_100)).toBe("waiting");
    expect(await sweepFargateSlot(config, h, 1_800_001_201)).toBe("stopped");
    expect(h.row?.state).toBe("stopped");
    expect(await stopCandidateFargateTask(candidateId, config, h)).toBe("stopped");
  });
});

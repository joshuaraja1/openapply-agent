import { describe, expect, it } from "vitest";
import { waitForOwnerMaterials, type OwnerMaterialContinuationPorts }
  from "../src/cloud/owner-material-continuation.js";

const scope = { candidateId: "4fd29cf4-edda-4e66-9440-172c167bb0aa",
  runId: "621e5016-1649-43b2-b97c-79219a9ac703",
  leaseToken: ["c7f715df", "0f49", "4be7", "a529", "40c8ca660f92"].join("-"),
  job: { provider: "greenhouse", employerId: "acme", requisitionId: "12345" } };
const binding = { attestationId: "86c64c54-9b3a-42c2-b949-a4b12ea645dc",
  leadId: "42e00652-c455-4b15-927d-a7875df1e75b",
  formFingerprint: "a".repeat(64), materialsSha256: "b".repeat(64),
  postUrl: "https://boards.greenhouse.io/acme/jobs/12345",
  expiresAtEpoch: 1_800_000_000 };

function harness() {
  let now = 0;
  let reads = 0;
  let stops = 0;
  let launchOutcome: "started" | "existing" | "capacity_busy" | "stopped" = "started";
  let readyAt = 3;
  let taskState: "running" | "stopped" = "running";
  const ports: OwnerMaterialContinuationPorts = {
    async launch() { return launchOutcome; },
    async readCommitted() { reads++; return reads >= readyAt ? binding : null; },
    async taskState() { return taskState; },
    async stop() { stops++; },
    now: () => now,
    async sleep(ms) { now += ms; },
  };
  return { ports, get reads() { return reads; }, get stops() { return stops; },
    setLaunch(value: typeof launchOutcome) { launchOutcome = value; },
    setReadyAt(value: number) { readyAt = value; },
    setTaskState(value: typeof taskState) { taskState = value; } };
}

describe("same-lease owner material continuation", () => {
  it("waits for a committed capture while retaining the browser run lease", async () => {
    const h = harness();
    let authorizationChecks = 0;
    expect(await waitForOwnerMaterials(scope, async () => {
      authorizationChecks++; return true;
    }, h.ports, { maxWaitMs: 5_000, pollMs: 100 })).toEqual(binding);
    expect(h.reads).toBe(3);
    expect(authorizationChecks).toBeGreaterThanOrEqual(4);
    expect(h.stops).toBe(1);
  });

  it("stops a pending task on authorization loss before returning without intent", async () => {
    const h = harness();
    h.setReadyAt(10);
    let checks = 0;
    expect(await waitForOwnerMaterials(scope, async () => ++checks < 3,
      h.ports, { maxWaitMs: 5_000, pollMs: 100 })).toBeNull();
    expect(h.reads).toBe(1);
    expect(h.stops).toBe(1);
  });

  it("bounds the wait and stops a task that never commits", async () => {
    const h = harness();
    h.setReadyAt(10);
    expect(await waitForOwnerMaterials(scope, async () => true,
      h.ports, { maxWaitMs: 250, pollMs: 100 })).toBeNull();
    expect(h.stops).toBe(1);
  });

  it("does not launch when capacity is busy and does not wait after a stopped task", async () => {
    const busy = harness();
    busy.setLaunch("capacity_busy");
    expect(await waitForOwnerMaterials(scope, async () => true, busy.ports)).toBeNull();
    expect(busy.reads).toBe(0);
    const stopped = harness();
    stopped.setTaskState("stopped");
    stopped.setReadyAt(10);
    expect(await waitForOwnerMaterials(scope, async () => true, stopped.ports)).toBeNull();
    expect(stopped.stops).toBe(1);
  });

  it("reconciles an ambiguous launch reply before the queue may release its lease", async () => {
    const h = harness();
    h.ports.launch = async () => { throw new Error("lost RunTask response"); };
    await expect(waitForOwnerMaterials(scope, async () => true, h.ports))
      .rejects.toThrow("lost RunTask response");
    expect(h.stops).toBe(1);
  });

  it("aborts a hung launch call and still runs exact-task stop", async () => {
    const h = harness();
    let aborted = false;
    h.ports.launch = async (_scope, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { aborted = true;
        reject(new Error("launch aborted")); }, { once: true });
    });
    expect(await waitForOwnerMaterials(scope, async () => true,
      h.ports, { maxWaitMs: 20, pollMs: 5 })).toBeNull();
    expect(aborted).toBe(true);
    expect(h.stops).toBe(1);
  });

  it("rejects a material binding returned after the deadline", async () => {
    const h = harness();
    h.ports.readCommitted = async () => {
      await h.ports.sleep(200);
      return binding;
    };
    expect(await waitForOwnerMaterials(scope, async () => true,
      h.ports, { maxWaitMs: 100, pollMs: 10 })).toBeNull();
    expect(h.stops).toBe(1);
  });
});

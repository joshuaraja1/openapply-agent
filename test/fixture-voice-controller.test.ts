import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDemoWorkflow, type FixtureDriver } from "../src/demo/local-workflow.js";
import { FixtureVoiceController, type VoiceAction, type VoicePlanner }
  from "../src/voice/fixture-controller.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
function planner(action: VoiceAction): VoicePlanner {
  return { async decide(_utterance, context) {
    expect(JSON.stringify(context)).not.toContain("avery@example.invalid");
    return action;
  } };
}
async function database() {
  const root = await mkdtemp(join(tmpdir(), "openapply-voice-fixture-"));
  roots.push(root);
  return join(root, "journal.sqlite");
}
const applicant = { name: "Avery Example", email: "avery@example.invalid" };

describe("fictional voice run", () => {
  it("keeps follow-up preferences and independent A/B progress through a restart", async () => {
    const path = await database();
    const workflow = new LocalDemoWorkflow(path);
    workflow.enqueue("fictional-user", { id: "a", jobId: "fixture-a", applicant, resumePath: "/missing/a.pdf" });
    workflow.enqueue("fictional-user", { id: "b", jobId: "fixture-b", applicant, resumePath: "/missing/b.pdf" });
    const first = workflow.claimNext("worker-a")!;
    const driver: FixtureDriver = {
      async prepare() { return { kind: "waiting-human", blocker: "Simulated challenge", checkpoint: {} }; },
      async submit() { throw new Error("No fixture submit"); }, async findReceipt() { return null; },
    };
    expect((await workflow.prepareClaimed(first.id, "worker-a", first.leaseEpoch, driver)).stage).toBe("WAITING_HUMAN");
    workflow.close();

    let controller = new FixtureVoiceController(path);
    const runId = controller.start("fictional-user");
    expect((await controller.hear(runId, "Find the roles", planner({ type: "find_roles" }))).spoken)
      .toContain("2 fictional roles");
    expect((await controller.hear(runId, "Add Chicago hybrid roles too", planner({ type: "update_search",
      remote: null, chicagoHybrid: true }))).spoken).toContain("Chicago hybrid: on");
    expect((await controller.hear(runId, "Show my draft", planner({ type: "review_draft",
      applicationId: "a" }))).spoken).toContain("has not been rendered");
    controller.close();

    controller = new FixtureVoiceController(path);
    let seenContext: unknown;
    await controller.hear(runId, "What is happening?", { async decide(_utterance, context) {
      seenContext = context; return { type: "status" }; } });
    expect(seenContext).toMatchObject({ chicagoHybrid: true, applications: [
      { id: "a", stage: "WAITING_HUMAN" }, { id: "b", stage: "QUEUED" }] });
    expect((await controller.hear(runId, "Pause", planner({ type: "pause" }))).spoken).toContain("paused");
    expect(controller.execute(runId, { type: "status" }).spoken).toContain("Dispatch is paused");
    controller.close();

    const paused = new LocalDemoWorkflow(path);
    expect(paused.claimNext("worker-b")).toBeUndefined();
    paused.close();
    controller = new FixtureVoiceController(path);
    await controller.hear(runId, "Resume", planner({ type: "resume" }));
    expect(controller.execute(runId, { type: "status" }).spoken).toContain("Dispatch is running");
    controller.close();
    const resumed = new LocalDemoWorkflow(path);
    expect(resumed.get("a")?.stage).toBe("WAITING_HUMAN");
    expect(resumed.claimNext("worker-b")?.id).toBe("b");
    resumed.close();
  });

  it("rejects cross-user role control and never skips an attempted submission", async () => {
    const path = await database();
    const workflow = new LocalDemoWorkflow(path);
    workflow.enqueue("other-user", { id: "other", jobId: "fixture-other", applicant,
      resumePath: "/missing/other.pdf" });
    workflow.enqueue("fictional-user", { id: "mine", jobId: "fixture-mine", applicant,
      resumePath: "/missing/mine.pdf" });
    workflow.enqueue("fictional-user", { id: "attempted", jobId: "fixture-attempted", applicant,
      resumePath: "/missing/attempted.pdf" });
    const controller = new FixtureVoiceController(path);
    const runId = controller.start("fictional-user");
    expect(() => controller.execute(runId, { type: "skip_role", applicationId: "other" }))
      .toThrow("not found");
    expect(workflow.get("other")?.stage).toBe("QUEUED");
    workflow.skipQueued("other-user", "other");
    expect(controller.execute(runId, { type: "skip_role", applicationId: "mine" }).applications)
      .toContainEqual({ id: "mine", stage: "CANCELLED" });
    expect(() => controller.execute(runId, { type: "skip_role", applicationId: "mine" }))
      .toThrow("cannot be skipped");
    const claim = workflow.claimNext("worker")!;
    expect(claim.id).toBe("attempted");
    const driver: FixtureDriver = {
      async prepare() { return { kind: "ready", checkpoint: {} }; },
      async submit() { throw new Error("Response lost"); },
      async findReceipt() { return null; },
    };
    const ready = await workflow.prepareClaimed(claim.id, "worker", claim.leaseEpoch, driver);
    expect((await workflow.submitReady(ready.id, "worker", ready.leaseEpoch, driver)).stage)
      .toBe("SUBMISSION_UNKNOWN");
    expect(() => controller.execute(runId, { type: "skip_role", applicationId: "attempted" }))
      .toThrow("cannot be skipped");
    expect(workflow.get("attempted")?.attemptId).toBeTruthy();
    controller.close(); workflow.close();
  });

  it("keeps cancellation across restart and rejects further commands", async () => {
    const path = await database();
    const workflow = new LocalDemoWorkflow(path);
    workflow.enqueue("fictional-user", { id: "mine", jobId: "fixture-mine", applicant,
      resumePath: "/missing/mine.pdf" });
    workflow.close();
    let controller = new FixtureVoiceController(path);
    const runId = controller.start("fictional-user");
    expect(controller.execute(runId, { type: "cancel" }).applications)
      .toContainEqual({ id: "mine", stage: "CANCELLED" });
    controller.close();
    controller = new FixtureVoiceController(path);
    expect(() => controller.execute(runId, { type: "resume" })).toThrow("cancelled");
    expect(controller.execute(runId, { type: "status" }).spoken).toContain("CANCELLED");
    controller.close();
  });
});

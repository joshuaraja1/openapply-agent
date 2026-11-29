import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { LocalDemoWorkflow, type FixtureDriver, type FixtureReceipt } from "../src/demo/local-workflow.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixtureServer() {
  const solved = new Set<string>();
  const receipts = new Map<string, FixtureReceipt>();
  const clicks = new Map<string, number>();
  let loseResponseFor: string | undefined;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const jobId = decodeURIComponent(url.pathname.split("/")[2] ?? "");
    response.setHeader("content-type", "application/json");
    if (url.pathname.startsWith("/state/")) response.end(JSON.stringify({ solved: solved.has(jobId) }));
    else if (url.pathname.startsWith("/receipt/")) {
      const receipt = receipts.get(jobId);
      response.statusCode = receipt ? 200 : 404;
      response.end(JSON.stringify(receipt ?? {}));
    } else if (url.pathname === "/submit" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const payload = JSON.parse(body) as { applicationId: string; jobId: string; attemptId: string };
      clicks.set(payload.jobId, (clicks.get(payload.jobId) ?? 0) + 1);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fixture server has no port");
      const receipt = { receiptId: `receipt-${payload.jobId}`, jobId: payload.jobId,
        confirmationUrl: `http://127.0.0.1:${address.port}/apply/${payload.jobId}/confirmation?applicationId=${payload.applicationId}` };
      receipts.set(payload.jobId, receipt);
      if (loseResponseFor === payload.jobId) { response.destroy(); return; }
      response.end(JSON.stringify(receipt));
    } else { response.statusCode = 404; response.end("{}"); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server has no port");
  return { url: `http://127.0.0.1:${address.port}`, solved, clicks,
    loseResponse(jobId: string) { loseResponseFor = jobId; } };
}

async function processRun(db: string, url: string, command: string, ...args: string[]) {
  const result = await execFileAsync(process.execPath, ["--import", "tsx",
    "test/helpers/local-demo-worker.ts", db, url, command, ...args],
  { cwd: process.cwd(), timeout: 15_000 });
  return JSON.parse(result.stdout) as Array<{ id: string; stage: string }>;
}

describe("local durable fixture workflow", () => {
  it("parks A, completes B, restarts its worker, then resumes A without duplicate submits", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const dbPath = join(root, "workflow.sqlite");
    const fixture = await fixtureServer();
    const workflow = new LocalDemoWorkflow(dbPath);
    workflow.enqueue("fictional-user", { id: "a", jobId: "fixture-a",
      applicant: { name: "Avery Example", email: "avery@example.invalid" }, resumePath: "/fixture/avery.pdf" });
    workflow.enqueue("fictional-user", { id: "b", jobId: "fixture-b",
      applicant: { name: "Avery Example", email: "avery@example.invalid" }, resumePath: "/fixture/avery.pdf" });
    workflow.close();

    expect((await processRun(dbPath, fixture.url, "run-one")).find((row) => row.id === "a")?.stage)
      .toBe("WAITING_HUMAN");
    expect((await processRun(dbPath, fixture.url, "run-one")).find((row) => row.id === "b")?.stage)
      .toBe("SUBMITTED");
    const reopened = new LocalDemoWorkflow(dbPath);
    const intervention = reopened.get("a")!.interventionId!;
    expect(reopened.get("b")?.receipt?.jobId).toBe("fixture-b");
    reopened.close();

    fixture.solved.add("fixture-a");
    await processRun(dbPath, fixture.url, "resume", "a", intervention, "handoff-event-1");
    expect((await processRun(dbPath, fixture.url, "run-one")).find((row) => row.id === "a")?.stage)
      .toBe("SUBMITTED");
    expect(fixture.clicks.get("fixture-a")).toBe(1);
    expect(fixture.clicks.get("fixture-b")).toBe(1);
  });

  it("reconciles a lost submit response after restart without another click", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const dbPath = join(root, "workflow.sqlite");
    const fixture = await fixtureServer();
    fixture.loseResponse("fixture-b");
    const workflow = new LocalDemoWorkflow(dbPath);
    workflow.enqueue("fictional-user", { id: "b", jobId: "fixture-b",
      applicant: { name: "Avery Example", email: "avery@example.invalid" }, resumePath: "/fixture/avery.pdf" });
    workflow.close();
    expect((await processRun(dbPath, fixture.url, "run-one"))[0]?.stage).toBe("SUBMISSION_UNKNOWN");
    expect((await processRun(dbPath, fixture.url, "run-one"))[0]?.stage).toBe("SUBMISSION_UNKNOWN");
    expect((await processRun(dbPath, fixture.url, "reconcile", "b"))[0]?.stage).toBe("SUBMITTED");
    expect(fixture.clicks.get("fixture-b")).toBe(1);
  });

  it("rejects a stale lease and a receipt for a different job", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const workflow = new LocalDemoWorkflow(join(root, "workflow.sqlite"));
    workflow.enqueue("fictional-user", { id: "b", jobId: "fixture-b",
      applicant: { name: "Avery Example", email: "avery@example.invalid" }, resumePath: "/fixture/avery.pdf" });
    const claimed = workflow.claimNext("worker-1")!;
    const driver: FixtureDriver = { async prepare() { return { kind: "ready", checkpoint: {} }; },
      async submit() { throw new Error("No click"); }, async findReceipt() { return null; } };
    await expect(workflow.prepareClaimed("b", "worker-old", claimed.leaseEpoch, driver))
      .rejects.toThrow("Stale workflow lease");
    const ready = await workflow.prepareClaimed("b", "worker-1", claimed.leaseEpoch, driver);
    expect(ready.stage).toBe("READY_TO_SUBMIT");
    const unknown = await workflow.submitReady("b", ready.leaseOwner!, ready.leaseEpoch, driver);
    expect(unknown.stage).toBe("SUBMISSION_UNKNOWN");
    expect(() => workflow.confirm("b", { receiptId: "wrong", jobId: "fixture-a",
      confirmationUrl: "http://127.0.0.1:3333/receipt" })).toThrow("Receipt does not prove");
    expect(() => workflow.confirm("b", { receiptId: "wrong-app", jobId: "fixture-b",
      confirmationUrl: "http://127.0.0.1:3333/apply/fixture-b/confirmation?applicationId=a" }))
      .toThrow("Receipt does not prove");
    workflow.close();
  });

  it("serializes active work on the same fixture account while keeping waiting work nonblocking", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const workflow = new LocalDemoWorkflow(join(root, "workflow.sqlite"));
    const applicant = { name: "Avery Example", email: "avery@example.invalid" };
    workflow.enqueue("fictional-user", { id: "a", jobId: "fixture-a", applicant,
      accountKey: "same-ats-account", resumePath: "/fixture/avery.pdf" });
    workflow.enqueue("fictional-user", { id: "b", jobId: "fixture-b", applicant,
      accountKey: "same-ats-account", resumePath: "/fixture/avery.pdf" });
    const a = workflow.claimNext("worker-a")!;
    expect(a.id).toBe("a");
    expect(workflow.claimNext("worker-b")).toBeUndefined();
    const driver: FixtureDriver = { async prepare() {
      return { kind: "waiting-human", blocker: "Simulated challenge", checkpoint: {} };
    }, async submit() { throw new Error("No submit"); }, async findReceipt() { return null; } };
    await workflow.prepareClaimed(a.id, "worker-a", a.leaseEpoch, driver);
    expect(workflow.claimNext("worker-b")?.id).toBe("b");
    workflow.close();
  });

  it("recovers READY after a worker exits before submit, then sends once", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const dbPath = join(root, "workflow.sqlite");
    const fixture = await fixtureServer();
    const workflow = new LocalDemoWorkflow(dbPath);
    workflow.enqueue("fictional-user", { id: "b", jobId: "fixture-b",
      applicant: { name: "Avery Example", email: "avery@example.invalid" },
      resumePath: "/fixture/avery.pdf" });
    workflow.close();
    expect((await processRun(dbPath, fixture.url, "prepare-only"))[0]?.stage).toBe("READY_TO_SUBMIT");
    const afterCrash = new LocalDemoWorkflow(dbPath);
    expect(afterCrash.claimNext("other-worker")).toBeUndefined();
    // Fault injection: the first process has exited, so expire only its lease.
    afterCrash.db.prepare("UPDATE demo_applications SET lease_expires_at=? WHERE id='b'")
      .run(Date.now() - 1);
    afterCrash.close();
    expect((await processRun(dbPath, fixture.url, "run-one"))[0]?.stage).toBe("SUBMITTED");
    expect(fixture.clicks.get("fixture-b")).toBe(1);
  });

  it("keeps an ATS account locked through an in-flight submit", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const workflow = new LocalDemoWorkflow(join(root, "workflow.sqlite"));
    const applicant = { name: "Avery Example", email: "avery@example.invalid" };
    workflow.enqueue("fictional-user", { id: "a", jobId: "fixture-a", applicant,
      accountKey: "same-ats-account", resumePath: "/fixture/avery.pdf" });
    workflow.enqueue("fictional-user", { id: "b", jobId: "fixture-b", applicant,
      accountKey: "same-ats-account", resumePath: "/fixture/avery.pdf" });
    const claim = workflow.claimNext("worker-a")!;
    let finish!: (receipt: FixtureReceipt) => void;
    const driver: FixtureDriver = {
      async prepare() { return { kind: "ready", checkpoint: {} }; },
      submit: () => new Promise<FixtureReceipt>(resolve => { finish = resolve; }),
      async findReceipt() { return null; },
    };
    const ready = await workflow.prepareClaimed("a", "worker-a", claim.leaseEpoch, driver);
    expect(workflow.claimNext("worker-b")).toBeUndefined();
    const pending = workflow.submitReady("a", ready.leaseOwner!, ready.leaseEpoch, driver);
    expect(workflow.get("a")?.stage).toBe("SUBMITTING");
    expect(workflow.claimNext("worker-b")).toBeUndefined();
    finish({ receiptId: "fixture-receipt-a", jobId: "fixture-a",
      confirmationUrl: "http://127.0.0.1:3333/apply/fixture-a/confirmation?applicationId=a" });
    expect((await pending).stage).toBe("SUBMITTED");
    expect(workflow.claimNext("worker-b")?.id).toBe("b");
    workflow.close();
  });

  it("pauses dispatch before a durable submit intent and resumes only on explicit command", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const path = join(root, "workflow.sqlite");
    const workflow = new LocalDemoWorkflow(path);
    const applicant = { name: "Avery Example", email: "avery@example.invalid" };
    workflow.enqueue("fictional-user", { id: "paused", jobId: "fixture-b", applicant,
      resumePath: "/fixture/avery.pdf" });
    const claim = workflow.claimNext("worker")!;
    const driver: FixtureDriver = { async prepare() { return { kind: "ready", checkpoint: {} }; },
      async submit() { throw new Error("Must not click"); }, async findReceipt() { return null; } };
    const ready = await workflow.prepareClaimed(claim.id, "worker", claim.leaseEpoch, driver);
    workflow.pauseUser("fictional-user");
    await expect(workflow.submitReady(ready.id, "worker", ready.leaseEpoch, driver))
      .rejects.toThrow(/paused/);
    expect(workflow.get(ready.id)?.attemptId).toBeUndefined();
    workflow.close();
    const reopened = new LocalDemoWorkflow(path);
    expect(reopened.claimNext("other-worker", Date.now() + 31_000)).toBeUndefined();
    reopened.resumeUser("fictional-user");
    expect(reopened.claimNext("other-worker", Date.now() + 31_000)?.id).toBe("paused");
    reopened.close();
  });

  it("revokes queued work while preserving the outcome of an already-started Submit", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const workflow = new LocalDemoWorkflow(join(root, "workflow.sqlite"));
    const applicant = { name: "Avery Example", email: "avery@example.invalid" };
    workflow.enqueue("fictional-user", { id: "active", jobId: "fixture-b", applicant,
      resumePath: "/fixture/avery.pdf" });
    workflow.enqueue("fictional-user", { id: "queued", jobId: "fixture-c", applicant,
      resumePath: "/fixture/avery.pdf" });
    const claim = workflow.claimNext("worker")!;
    let finish!: (receipt: FixtureReceipt) => void;
    const driver: FixtureDriver = { async prepare() { return { kind: "ready", checkpoint: {} }; },
      submit: () => new Promise<FixtureReceipt>(resolve => { finish = resolve; }),
      async findReceipt() { return null; } };
    const ready = await workflow.prepareClaimed(claim.id, "worker", claim.leaseEpoch, driver);
    const pending = workflow.submitReady(ready.id, "worker", ready.leaseEpoch, driver);
    expect(workflow.get("active")?.stage).toBe("SUBMITTING");
    workflow.revokeUser("fictional-user");
    expect(workflow.get("queued")?.stage).toBe("CANCELLED");
    expect(workflow.get("active")?.stage).toBe("SUBMITTING");
    expect(workflow.claimNext("other-worker")).toBeUndefined();
    finish({ receiptId: "receipt-active", jobId: "fixture-b",
      confirmationUrl: "http://127.0.0.1:3333/apply/fixture-b/confirmation?applicationId=active" });
    expect((await pending).stage).toBe("SUBMITTED");
    expect(() => workflow.resumeUser("fictional-user")).toThrow(/revoked/);
    expect(() => workflow.enqueue("fictional-user", { id: "new", jobId: "fixture-d", applicant,
      resumePath: "/fixture/avery.pdf" })).toThrow(/revoked/);
    workflow.close();
  });

  it("rejects a duplicate requisition for one user while allowing a separate user", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const workflow = new LocalDemoWorkflow(join(root, "workflow.sqlite"));
    const application = { id: "first", jobId: "fixture-b",
      applicant: { name: "Avery Example", email: "avery@example.invalid" },
      resumePath: "/fixture/avery.pdf" };
    workflow.enqueue("user-one", application);
    expect(() => workflow.enqueue("user-one", { ...application, id: "duplicate" })).toThrow();
    workflow.enqueue("user-two", { ...application, id: "other-user" });
    expect(workflow.list().map(item => item.id)).toEqual(["first", "other-user"]);
    workflow.close();
  });

  it("checks revocation again at the final click after asynchronous browser preparation", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const workflow = new LocalDemoWorkflow(join(root, "workflow.sqlite"));
    workflow.enqueue("fictional-user", { id: "revoked-before-click", jobId: "fixture-b",
      applicant: { name: "Avery Example", email: "avery@example.invalid" },
      resumePath: "/fixture/avery.pdf" });
    const claim = workflow.claimNext("worker")!;
    let continueBrowser!: () => void;
    let clicks = 0;
    const driver: FixtureDriver = { async prepare() { return { kind: "ready", checkpoint: {} }; },
      async submit(_application, _attemptId, beforeFinalClick) {
        await new Promise<void>(resolve => { continueBrowser = resolve; });
        beforeFinalClick();
        clicks++;
        throw new Error("No fixture submit expected");
      }, async findReceipt() { return null; } };
    const ready = await workflow.prepareClaimed(claim.id, "worker", claim.leaseEpoch, driver);
    const pending = workflow.submitReady(ready.id, "worker", ready.leaseEpoch, driver);
    expect(workflow.get(ready.id)?.stage).toBe("SUBMITTING");
    workflow.revokeUser("fictional-user");
    continueBrowser();
    expect((await pending).stage).toBe("SUBMISSION_UNKNOWN");
    expect(clicks).toBe(0);
    workflow.close();
  });

  it("does not regress a confirmed attempt when an in-flight browser call errors late", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-durable-demo-")); roots.push(root);
    const workflow = new LocalDemoWorkflow(join(root, "workflow.sqlite"));
    workflow.enqueue("fictional-user", { id: "late-error", jobId: "fixture-b",
      applicant: { name: "Avery Example", email: "avery@example.invalid" },
      resumePath: "/fixture/avery.pdf" });
    const claimed = workflow.claimNext("worker")!;
    let failBrowser!: (error: Error) => void;
    const receipt: FixtureReceipt = { receiptId: "receipt-late-error", jobId: "fixture-b",
      confirmationUrl: "http://127.0.0.1:3333/apply/fixture-b/confirmation?applicationId=late-error" };
    const driver: FixtureDriver = { async prepare() { return { kind: "ready", checkpoint: {} }; },
      submit: () => new Promise<FixtureReceipt>((_resolve, reject) => { failBrowser = reject; }),
      async findReceipt() { return receipt; } };
    const ready = await workflow.prepareClaimed(claimed.id, "worker", claimed.leaseEpoch, driver);
    const pending = workflow.submitReady(ready.id, "worker", ready.leaseEpoch, driver);
    expect((await workflow.reconcile(ready.id, driver)).stage).toBe("SUBMITTED");
    failBrowser(new Error("Late browser response lost"));
    expect((await pending).stage).toBe("SUBMITTED");
    const attempt = workflow.db.prepare("SELECT stage FROM demo_submission_attempts WHERE application_id=?")
      .get(ready.id) as { stage: string };
    expect(attempt.stage).toBe("confirmed");
    workflow.close();
  });
});

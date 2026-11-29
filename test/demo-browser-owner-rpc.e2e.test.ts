import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { FixtureBrowserOwnerClient } from "../src/demo/browser-owner-rpc.js";
import { startFixtureAtsServer, type FixtureApplication } from "../src/demo/fixture-browser.js";
import { LocalDemoWorkflow } from "../src/demo/local-workflow.js";

const execFileAsync = promisify(execFile);

function addControlSchema(databasePath: string): void {
  const db = new DatabaseSync(databasePath);
  try { db.exec(`CREATE TABLE IF NOT EXISTS demo_user_controls (
    user_id TEXT PRIMARY KEY, dispatch_enabled INTEGER NOT NULL DEFAULT 1,
    revoked INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
  ) STRICT;`); } finally { db.close(); }
}

function startAttempt(databasePath: string, applicationId: string, attemptId: string): void {
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("INSERT INTO demo_submission_attempts(id,application_id,stage,started_at) VALUES (?,?,'started',?)")
      .run(attemptId, applicationId, new Date().toISOString());
    db.prepare("UPDATE demo_applications SET stage='SUBMITTING',attempt_id=? WHERE id=?")
      .run(attemptId, applicationId);
  } finally { db.close(); }
}

function markPreparing(databasePath: string, applicationId: string): void {
  const db = new DatabaseSync(databasePath);
  try { db.prepare("UPDATE demo_applications SET stage='PREPARING' WHERE id=?").run(applicationId); }
  finally { db.close(); }
}

function saveCheckpoint(databasePath: string, applicationId: string, checkpoint: Record<string, unknown>): void {
  const db = new DatabaseSync(databasePath);
  try { db.prepare("UPDATE demo_applications SET checkpoint_json=? WHERE id=?")
    .run(JSON.stringify(checkpoint), applicationId); }
  finally { db.close(); }
}

async function startOwner(fixtureUrl: string, token: string, humanToken: string, journalPath: string): Promise<
  { child: ChildProcessWithoutNullStreams; url: string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/demo/browser-owner-cli.ts"], {
    cwd: process.cwd(), env: { ...process.env, OPENAPPLY_DEMO_FIXTURE_URL: fixtureUrl,
      OPENAPPLY_DEMO_OWNER_TOKEN: token, OPENAPPLY_DEMO_HANDOFF_TOKEN: humanToken,
      OPENAPPLY_DEMO_OWNER_ID: "fictional-user", OPENAPPLY_DEMO_JOURNAL_PATH: journalPath },
    stdio: ["pipe", "pipe", "pipe"] });
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    let error = "";
    const timeout = setTimeout(() => reject(new Error(`Browser owner startup timed out: ${error}`)), 15_000);
    child.stderr.on("data", chunk => { error += String(chunk); });
    child.stdout.on("data", chunk => {
      output += String(chunk);
      const line = output.split("\n")[0];
      if (line && output.includes("\n")) {
        clearTimeout(timeout);
        try { resolve((JSON.parse(line) as { url: string }).url); }
        catch (parseError) { reject(parseError); }
      }
    });
    child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Browser owner exited ${code}: ${error}`)); });
  });
  return { child, url };
}

async function worker(url: string, token: string, owner: string, session: string,
  command: string, extra?: string): Promise<unknown> {
  const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx",
    "test/helpers/demo-browser-rpc-worker.ts", url, owner, session, command,
    ...(extra ? [extra] : [])], { cwd: process.cwd(), timeout: 45_000,
    env: { ...process.env, OPENAPPLY_DEMO_OWNER_TOKEN: token } });
  return JSON.parse(stdout);
}

async function workflowWorker(databasePath: string, url: string, token: string, fixtureUrl: string): Promise<
  Array<{ id: string; stage: string; interventionId: string | null; sessionId: string | null }>> {
  const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx",
    "test/helpers/demo-browser-owner-workflow-worker.ts", databasePath, url, fixtureUrl, "run-one"],
  { cwd: process.cwd(), timeout: 45_000,
    env: { ...process.env, OPENAPPLY_DEMO_OWNER_TOKEN: token } });
  return JSON.parse(stdout);
}

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("separate browser owner RPC", () => {
  it("retains A's Chromium while worker processes exit, runs B, then resumes A after handoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-owner-rpc-e2e-"));
    const fixture = await startFixtureAtsServer();
    const token = randomBytes(32).toString("hex");
    const humanToken = randomBytes(32).toString("hex");
    let ownerProcess: ChildProcessWithoutNullStreams | undefined;
    try {
      const pdf = await PDFDocument.create(); pdf.addPage();
      const resumePath = join(root, "fictional-resume.pdf");
      const originalResume = await pdf.save();
      await writeFile(resumePath, originalResume);
      const applicant = { name: "Avery Example", email: "avery@example.invalid" };
      const a: FixtureApplication = { id: "application-a", jobId: "fixture-a", applicant, resumePath };
      const b: FixtureApplication = { id: "application-b", jobId: "fixture-b", applicant, resumePath };
      const databasePath = join(root, "workflow.sqlite");
      const journal = new LocalDemoWorkflow(databasePath);
      journal.enqueue("fictional-user", a);
      journal.enqueue("fictional-user", b);
      journal.close();
      addControlSchema(databasePath);
      markPreparing(databasePath, a.id);
      markPreparing(databasePath, b.id);
      const started = await startOwner(fixture.baseUrl, token, humanToken, databasePath);
      ownerProcess = started.child;
      const client = new FixtureBrowserOwnerClient(started.url, token);
      const humanClient = new FixtureBrowserOwnerClient(started.url, humanToken);
      await expect(client.open("fictional-user", { ...a,
        applicant: { name: "Different Person", email: "other@example.invalid" } }))
        .rejects.toThrow("Browser applicant differs from journal");
      const aSession = await client.open("fictional-user", a);
      const bSession = await client.open("fictional-user", b);
      await expect(client.open("different-user", { ...a, id: "other-user-application" }))
        .rejects.toThrow("outside this process scope");
      const parked = await worker(started.url, token, "fictional-user", aSession.id, "prepare") as {
        kind: string; checkpoint: Record<string, unknown> };
      expect(parked.kind).toBe("waiting-human");
      saveCheckpoint(databasePath, a.id, parked.checkpoint);
      expect((await client.status("fictional-user", aSession.id)).control).toBe("free");
      const stale = await client.acquireController("fictional-user", aSession.id);
      await client.releaseController("fictional-user", aSession.id, stale.token);
      const current = await client.acquireController("fictional-user", aSession.id);
      await expect(client.prepare("fictional-user", aSession.id, stale.token))
        .rejects.toThrow("Stale browser controller");
      await client.releaseController("fictional-user", aSession.id, current.token);
      await expect(client.status("different-user", aSession.id))
        .rejects.toThrow("outside this process scope");
      const wrongClient = new FixtureBrowserOwnerClient(started.url, "wrong-token");
      await expect(wrongClient.status("fictional-user", aSession.id)).rejects.toThrow("unauthorized");

      const crashed = await worker(started.url, token, "fictional-user", aSession.id,
        "crash-after-acquire") as { token: string };
      expect((await client.status("fictional-user", aSession.id)).control).toBe("worker");

      const preparedB = await worker(started.url, token, "fictional-user", bSession.id,
        "prepare") as { kind: string; checkpoint: Record<string, unknown> };
      expect(preparedB.kind).toBe("ready");
      saveCheckpoint(databasePath, b.id, preparedB.checkpoint);
      startAttempt(databasePath, b.id, "attempt-b");
      const finishedB = await worker(started.url, token, "fictional-user", bSession.id,
        "submit", "attempt-b") as { jobId: string };
      expect(finishedB.jobId).toBe("fixture-b");
      await new Promise(resolve => setTimeout(resolve, 1100));
      await expect(client.prepare("fictional-user", aSession.id, crashed.token))
        .rejects.toThrow("Stale browser controller");
      expect((await client.status("fictional-user", aSession.id)).id).toBe(aSession.id);
      await expect(client.acquireHandoff("fictional-user", aSession.id))
        .rejects.toThrow("role cannot use");
      const handoff = await humanClient.acquireHandoff("fictional-user", aSession.id);
      await expect(client.acquireController("fictional-user", aSession.id)).rejects.toThrow("controlled");
      await expect(client.closeSession("fictional-user", aSession.id))
        .rejects.toThrow("Human handoff controls");
      await expect(client.resolveSimulatedChallenge("fictional-user", aSession.id, handoff.token))
        .rejects.toThrow("role cannot use");
      expect((await humanClient.resolveSimulatedChallenge("fictional-user", aSession.id, handoff.token)).resolved).toBe(true);
      await humanClient.releaseHandoff("fictional-user", aSession.id, handoff.token);
      await expect(humanClient.resolveSimulatedChallenge("fictional-user", aSession.id, handoff.token))
        .rejects.toThrow("expired or revoked");

      const preparedAgain = await worker(started.url, token, "fictional-user", aSession.id, "prepare") as {
        kind: string; checkpoint: Record<string, unknown> };
      expect(preparedAgain.kind).toBe("ready");
      saveCheckpoint(databasePath, a.id, preparedAgain.checkpoint);
      const alteredPdf = await PDFDocument.create(); alteredPdf.addPage([250, 250]);
      startAttempt(databasePath, a.id, "attempt-a");
      await expect(worker(started.url, token, "fictional-user", aSession.id, "prepare"))
        .rejects.toThrow("Browser preparation is not permitted");
      await writeFile(resumePath, await alteredPdf.save());
      await expect(worker(started.url, token, "fictional-user", aSession.id, "submit", "attempt-a"))
        .rejects.toThrow("Fixture resume changed after preparation");
      expect(fixture.submissionRequests.get(a.id)).toBeUndefined();
      await writeFile(resumePath, originalResume);
      const receiptA = await worker(started.url, token, "fictional-user", aSession.id,
        "submit", "attempt-a") as { jobId: string };
      expect(receiptA.jobId).toBe("fixture-a");
      expect(await client.findReceipt("fictional-user", aSession.id)).toMatchObject(receiptA);
      expect(fixture.submissionRequests.get(a.id)).toBe(1);
      expect(fixture.submissionRequests.get(b.id)).toBe(1);
      await client.closeSession("fictional-user", aSession.id);
      await client.closeSession("fictional-user", bSession.id);
    } finally {
      if (ownerProcess) {
        ownerProcess.kill("SIGTERM");
        await new Promise<void>(resolve => ownerProcess!.once("exit", () => resolve()));
      }
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("joins the durable journal to the owner process across three worker lifetimes", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-owner-journal-e2e-"));
    const fixture = await startFixtureAtsServer();
    const token = randomBytes(32).toString("hex");
    const humanToken = randomBytes(32).toString("hex");
    let ownerProcess: ChildProcessWithoutNullStreams | undefined;
    try {
      const pdf = await PDFDocument.create(); pdf.addPage();
      const resumePath = join(root, "fictional-resume.pdf");
      await writeFile(resumePath, await pdf.save());
      const databasePath = join(root, "workflow.sqlite");
      const applicant = { name: "Avery Example", email: "avery@example.invalid" };
      const journal = new LocalDemoWorkflow(databasePath);
      journal.enqueue("fictional-user", { id: "application-a", jobId: "fixture-a", applicant, resumePath });
      journal.enqueue("fictional-user", { id: "application-b", jobId: "fixture-b", applicant, resumePath });
      journal.close();
      addControlSchema(databasePath);

      const started = await startOwner(fixture.baseUrl, token, humanToken, databasePath);
      ownerProcess = started.child;
      const client = new FixtureBrowserOwnerClient(started.url, token);
      const humanClient = new FixtureBrowserOwnerClient(started.url, humanToken);
      const first = await workflowWorker(databasePath, started.url, token, fixture.baseUrl);
      const parked = first.find(row => row.id === "application-a")!;
      expect(parked.stage).toBe("WAITING_HUMAN");
      expect(parked.sessionId).toBeTruthy();
      const second = await workflowWorker(databasePath, started.url, token, fixture.baseUrl);
      expect(second.find(row => row.id === "application-b")?.stage).toBe("SUBMITTED");
      expect((await client.status("fictional-user", parked.sessionId!)).control).toBe("free");

      const handoff = await humanClient.acquireHandoff("fictional-user", parked.sessionId!);
      await humanClient.resolveSimulatedChallenge("fictional-user", parked.sessionId!, handoff.token);
      await humanClient.releaseHandoff("fictional-user", parked.sessionId!, handoff.token);
      const resumed = new LocalDemoWorkflow(databasePath);
      resumed.resumeHuman("application-a", parked.interventionId!, "handoff-event-a");
      resumed.close();
      const third = await workflowWorker(databasePath, started.url, token, fixture.baseUrl);
      expect(third.find(row => row.id === "application-a")?.stage).toBe("SUBMITTED");
      expect(third.find(row => row.id === "application-a")?.sessionId).toBe(parked.sessionId);
      expect(fixture.submissionRequests.get("application-a")).toBe(1);
      expect(fixture.submissionRequests.get("application-b")).toBe(1);
    } finally {
      if (ownerProcess) {
        ownerProcess.kill("SIGTERM");
        await new Promise<void>(resolve => ownerProcess!.once("exit", () => resolve()));
      }
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("blocks the final click when dispatch is revoked during review navigation", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-owner-revoke-e2e-"));
    let entered!: () => void;
    let release!: () => void;
    const reviewEntered = new Promise<void>(resolve => { entered = resolve; });
    const reviewBarrier = new Promise<void>(resolve => { release = resolve; });
    let armed = false;
    const fixture = await startFixtureAtsServer({ beforeReviewResponse: async id => {
      if (armed && id === "application-revoke") { entered(); await reviewBarrier; }
    } });
    const token = randomBytes(32).toString("hex");
    const humanToken = randomBytes(32).toString("hex");
    let ownerProcess: ChildProcessWithoutNullStreams | undefined;
    try {
      const pdf = await PDFDocument.create(); pdf.addPage();
      const resumePath = join(root, "fictional-resume.pdf");
      await writeFile(resumePath, await pdf.save());
      const databasePath = join(root, "workflow.sqlite");
      const application: FixtureApplication = { id: "application-revoke", jobId: "fixture-b",
        applicant: { name: "Avery Example", email: "avery@example.invalid" }, resumePath };
      const journal = new LocalDemoWorkflow(databasePath);
      journal.enqueue("fictional-user", application);
      journal.close();
      addControlSchema(databasePath);
      markPreparing(databasePath, application.id);
      const started = await startOwner(fixture.baseUrl, token, humanToken, databasePath);
      ownerProcess = started.child;
      const client = new FixtureBrowserOwnerClient(started.url, token);
      const session = await client.open("fictional-user", application);
      const lease = await client.acquireController("fictional-user", session.id);
      try {
        const prepared = await client.prepare("fictional-user", session.id, lease.token);
        expect(prepared.kind).toBe("ready");
        saveCheckpoint(databasePath, application.id, prepared.checkpoint);
        await expect(client.submit("fictional-user", session.id, lease.token, "missing-intent"))
          .rejects.toThrow("Durable submit permit");
        expect(fixture.submissionRequests.get(application.id)).toBeUndefined();
        startAttempt(databasePath, application.id, "attempt-revoke");
        armed = true;
        const submitting = client.submit("fictional-user", session.id, lease.token, "attempt-revoke");
        await reviewEntered;
        const db = new DatabaseSync(databasePath);
        try {
          db.prepare("INSERT INTO demo_user_controls(user_id,dispatch_enabled,revoked,updated_at) VALUES (?,0,1,?)")
            .run("fictional-user", new Date().toISOString());
        } finally { db.close(); }
        release();
        await expect(submitting).rejects.toThrow("Durable submit permit is absent or revoked");
        expect(fixture.submissionRequests.get(application.id)).toBeUndefined();
      } finally {
        release();
        await client.releaseController("fictional-user", session.id, lease.token).catch(() => {});
      }
    } finally {
      release();
      if (ownerProcess) {
        ownerProcess.kill("SIGTERM");
        await new Promise<void>(resolve => ownerProcess!.once("exit", () => resolve()));
      }
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});

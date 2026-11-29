/** Loopback-only, authenticated browser owner for the fictional ATS demo.
 * Workers receive bounded RPC methods, never Playwright handles or CDP access. */
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalBrowserSessionManager, type SessionStatus } from "./browser-session-manager.js";
import { FixtureBrowserAdapter, type FixtureApplication, type FixturePreparation, type FixtureReceipt } from "./fixture-browser.js";
import type { FixtureDriver } from "./local-workflow.js";

type Lease = { token: string; fence: number; expiresAt: number };
type Handoff = { token: string; expiresAt: number };
type Stored = { ownerId: string; application: FixtureApplication; profileParent: string };

export interface BrowserOwnerRpc {
  url: string;
  close(): Promise<void>;
}

function ids(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
}

function equalToken(expected: string, supplied: string): boolean {
  const a = Buffer.from(expected), b = Buffer.from(supplied);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function bodyOf(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += chunk.length;
    if (size > 20_000) throw new Error("RPC body too large");
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("RPC body must be an object");
  return value as Record<string, unknown>;
}

function respond(res: import("node:http").ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(value));
}

/** Browser processes outlive all individual worker RPC client processes. */
export async function startFixtureBrowserOwner(options: {
  fixtureBaseUrl: string;
  authToken: string;
  handoffAuthToken: string;
  ownerId: string;
  journalPath: string;
  sessionTtlMs?: number;
  maximumSessions?: number;
}): Promise<BrowserOwnerRpc> {
  if (options.authToken.length < 32) throw new Error("Browser owner token must have at least 32 characters");
  if (options.handoffAuthToken.length < 32 || options.handoffAuthToken === options.authToken)
    throw new Error("Browser handoff token must be separate and have at least 32 characters");
  if (!ids(options.ownerId)) throw new Error("Browser owner ID is invalid");
  if (!options.journalPath) throw new Error("Browser owner requires a durable workflow journal");
  new FixtureBrowserAdapter(options.fixtureBaseUrl);
  // Read-only: only the workflow may create submit intents or change user dispatch.
  // Missing/corrupt schema fails closed at the final click.
  const journal = new DatabaseSync(options.journalPath, { readOnly: true });
  const journalApplication = (application: FixtureApplication) => {
    const row = journal.prepare(`SELECT user_id,job_id,resume_path,applicant_json,checkpoint_json,
      stage,attempt_id FROM demo_applications WHERE id=?`).get(application.id) as {
        user_id: string; job_id: string; resume_path: string; applicant_json: string;
        checkpoint_json: string; stage: string; attempt_id: string | null;
      } | undefined;
    if (!row || row.user_id !== options.ownerId || row.job_id !== application.jobId
      || row.resume_path !== application.resumePath) throw new Error("Browser application differs from journal");
    const applicant = JSON.parse(row.applicant_json) as FixtureApplication["applicant"];
    if (applicant.name !== application.applicant.name || applicant.email !== application.applicant.email)
      throw new Error("Browser applicant differs from journal");
    return row;
  };
  const assertSubmitPermit = (application: FixtureApplication, attemptId: string): void => {
    const applicationRow = journalApplication(application);
    const savedCheckpoint = JSON.parse(applicationRow.checkpoint_json) as Record<string, unknown>;
    if (typeof savedCheckpoint.resumeSha256 !== "string"
      || savedCheckpoint.resumeSha256 !== application.checkpoint?.resumeSha256)
      throw new Error("Reviewed resume differs from journal");
    const row = journal.prepare(`SELECT a.user_id,a.job_id,a.resume_path,a.stage,a.attempt_id,
      t.stage AS attempt_stage,c.dispatch_enabled,c.revoked
      FROM demo_applications a
      JOIN demo_submission_attempts t ON t.application_id=a.id AND t.id=a.attempt_id
      LEFT JOIN demo_user_controls c ON c.user_id=a.user_id
      WHERE a.id=?`).get(application.id) as {
        user_id: string; job_id: string; resume_path: string; stage: string;
        attempt_id: string; attempt_stage: string;
        dispatch_enabled: number | null; revoked: number | null;
      } | undefined;
    if (!row || row.user_id !== options.ownerId || row.job_id !== application.jobId
      || row.resume_path !== application.resumePath || row.stage !== "SUBMITTING"
      || row.attempt_id !== attemptId || row.attempt_stage !== "started"
      || row.dispatch_enabled === 0 || row.revoked === 1)
      throw new Error("Durable submit permit is absent or revoked");
  };
  const manager = new LocalBrowserSessionManager(undefined, Date.now,
    options.maximumSessions ?? 4, options.sessionTtlMs ?? 30 * 60_000);
  const sessions = new Map<string, Stored>();
  const adapters = new Map<string, FixtureBrowserAdapter>();
  const byApplication = new Map<string, string>();
  const opening = new Set<string>();

  const sweep = async () => {
    for (const id of await manager.sweepExpired()) {
      const stored = sessions.get(id);
      if (stored) {
        sessions.delete(id);
        adapters.delete(id);
        byApplication.delete(`${stored.ownerId}\0${stored.application.id}`);
        await rm(stored.profileParent, { recursive: true, force: true });
      }
    }
  };

  const run = async (data: Record<string, unknown>, role: "worker" | "human"): Promise<unknown> => {
    await sweep();
    const command = data.command;
    const ownerId = data.ownerId;
    if (!ids(ownerId) || typeof command !== "string") throw new Error("Invalid RPC owner or command");
    if (ownerId !== options.ownerId) throw new Error("Browser owner is outside this process scope");
    const humanCommand = ["acquire-handoff", "release-handoff", "resolve-simulated-challenge"].includes(command);
    if (humanCommand !== (role === "human") && command !== "status")
      throw new Error("Browser owner role cannot use this command");
    if (command === "open") {
      const application = data.application;
      if (!application || typeof application !== "object" || Array.isArray(application))
        throw new Error("Invalid fixture application");
      const app = application as FixtureApplication;
      if (!ids(app.id) || !ids(app.jobId) || !app.applicant
        || typeof app.applicant.name !== "string" || !app.applicant.name.trim()
        || typeof app.applicant.email !== "string" || !app.applicant.email.trim()
        || typeof app.resumePath !== "string" || !app.resumePath)
        throw new Error("Invalid fixture application");
      const journalRow = journalApplication(app);
      if (journalRow.stage !== "PREPARING" || journalRow.attempt_id)
        throw new Error("Browser opening is not permitted by journal stage");
      const key = `${ownerId}\0${app.id}`;
      const existing = byApplication.get(key);
      if (existing) {
        const saved = sessions.get(existing);
        if (saved?.application.jobId !== app.jobId || saved.application.resumePath !== app.resumePath
          || saved.application.applicant.name !== app.applicant.name
          || saved.application.applicant.email !== app.applicant.email)
          throw new Error("Application browser session belongs to different immutable inputs");
        return manager.status(ownerId, existing);
      }
      if (opening.has(key)) throw new Error("Application browser session is opening");
      opening.add(key);
      const profileParent = await mkdtemp(join(tmpdir(), "openapply-demo-browser-owner-"));
      try {
        const status = await manager.open(ownerId, app.id,
          { profileDirectory: join(profileParent, "profile"), headless: true, serviceWorkers: "block" });
        sessions.set(status.id, { ownerId, application: structuredClone(app), profileParent });
        byApplication.set(key, status.id);
        return status;
      } catch (error) {
        await rm(profileParent, { recursive: true, force: true });
        throw error;
      } finally { opening.delete(key); }
    }
    const sessionId = data.sessionId;
    if (!ids(sessionId)) throw new Error("Invalid session ID");
    const stored = sessions.get(sessionId);
    if (!stored || stored.ownerId !== ownerId) throw new Error("Browser session not found");
    if (command === "status") return manager.status(ownerId, sessionId);
    if (command === "close") {
      if (manager.status(ownerId, sessionId).control === "human")
        throw new Error("Human handoff controls this browser session");
      await manager.close(ownerId, sessionId);
      sessions.delete(sessionId);
      adapters.delete(sessionId);
      byApplication.delete(`${ownerId}\0${stored.application.id}`);
      await rm(stored.profileParent, { recursive: true, force: true });
      return { closed: true };
    }
    if (command === "acquire-controller")
      return manager.acquireController(ownerId, sessionId,
        typeof data.leaseMs === "number" ? data.leaseMs : 30_000);
    if (command === "renew-controller") {
      if (!ids(data.token)) throw new Error("Controller token required");
      return manager.renewController(ownerId, sessionId, data.token,
        typeof data.leaseMs === "number" ? data.leaseMs : 30_000);
    }
    if (command === "release-controller") {
      if (!ids(data.token)) throw new Error("Controller token required");
      manager.releaseController(ownerId, sessionId, data.token);
      return { released: true };
    }
    if (command === "prepare" || command === "submit") {
      if (!ids(data.token)) throw new Error("Controller token required");
      if (command === "submit" && !ids(data.attemptId)) throw new Error("Attempt ID required");
      return manager.runContextAction(ownerId, sessionId, data.token, async context => {
        if (command === "prepare") {
          const record = journalApplication(stored.application);
          if (record.stage !== "PREPARING" || record.attempt_id)
            throw new Error("Browser preparation is not permitted by journal stage");
        }
        let adapter = adapters.get(sessionId);
        if (!adapter) {
          adapter = new FixtureBrowserAdapter(options.fixtureBaseUrl, { context });
          adapters.set(sessionId, adapter);
        }
        if (command === "prepare") {
          const prepared = await adapter.prepare(stored.application);
          stored.application = { ...stored.application, checkpoint: prepared.checkpoint };
          return prepared;
        }
        return adapter.submit(stored.application, data.attemptId as string, () => {
          manager.renewController(ownerId, sessionId, data.token as string, 30_000);
          assertSubmitPermit(stored.application, data.attemptId as string);
        });
      });
    }
    if (command === "find-receipt") {
      // Reconciliation is read-only and does not require the browser or a controller lease.
      const adapter = new FixtureBrowserAdapter(options.fixtureBaseUrl);
      return adapter.findReceipt(stored.application);
    }
    if (command === "acquire-handoff")
      return manager.acquireHandoff(ownerId, sessionId,
        typeof data.ttlMs === "number" ? data.ttlMs : 5 * 60_000);
    if (command === "release-handoff") {
      if (!ids(data.token)) throw new Error("Handoff token required");
      manager.releaseHandoff(ownerId, sessionId, data.token);
      return { released: true };
    }
    if (command === "resolve-simulated-challenge") {
      if (!ids(data.token)) throw new Error("Handoff token required");
      return manager.runHandoffAction(ownerId, sessionId, data.token, async page => {
        await page.goto(`${options.fixtureBaseUrl}/apply/${stored.application.jobId}/review?applicationId=${stored.application.id}`);
        manager.assertHandoffActive(ownerId, sessionId, data.token as string);
        await page.getByRole("button", { name: "I completed the simulated challenge" }).click({ timeout: 5000 });
        await page.locator("#challenge").waitFor({ state: "detached" });
        return { resolved: true, simulation: true };
      });
    }
    throw new Error("Unsupported browser owner RPC command");
  };

  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/rpc") return respond(res, 404, { error: "not found" });
    const supplied = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice(7) : "";
    const role = equalToken(options.authToken, supplied) ? "worker"
      : equalToken(options.handoffAuthToken, supplied) ? "human" : undefined;
    if (!role) return respond(res, 401, { error: "unauthorized" });
    try { respond(res, 200, { result: await run(await bodyOf(req), role) }); }
    catch (error) { respond(res, 409, { error: error instanceof Error ? error.message : "RPC failed" }); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Browser owner did not bind TCP");
  const timer = setInterval(() => { void sweep().catch(() => {}); }, 1000);
  timer.unref();
  return { url: `http://127.0.0.1:${address.port}`,
    async close() {
      clearInterval(timer);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await sweep();
      for (const [id, stored] of sessions) {
        await manager.close(stored.ownerId, id).catch(() => {});
        await rm(stored.profileParent, { recursive: true, force: true });
      }
      sessions.clear(); adapters.clear(); byApplication.clear(); journal.close();
    } };
}

/** Only bounded DTOs cross this client boundary; no Page or BrowserContext is exposed. */
export class FixtureBrowserOwnerClient {
  constructor(readonly url: string, private readonly authToken: string) {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password)
      throw new Error("Browser owner RPC must use loopback");
  }

  private async call<T>(command: string, ownerId: string, data: Record<string, unknown>): Promise<T> {
    const response = await fetch(`${this.url}/rpc`, { method: "POST",
      headers: { authorization: `Bearer ${this.authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ command, ownerId, ...data }) });
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== "object") throw new Error("Invalid browser owner RPC response");
    if (!response.ok) throw new Error("error" in parsed ? String(parsed.error) : `Browser owner RPC ${response.status}`);
    if (!("result" in parsed)) throw new Error("Browser owner RPC result missing");
    return parsed.result as T;
  }

  open(ownerId: string, application: FixtureApplication): Promise<SessionStatus> {
    return this.call("open", ownerId, { application });
  }
  status(ownerId: string, sessionId: string): Promise<SessionStatus> {
    return this.call("status", ownerId, { sessionId });
  }
  closeSession(ownerId: string, sessionId: string): Promise<void> {
    return this.call("close", ownerId, { sessionId });
  }
  acquireController(ownerId: string, sessionId: string, leaseMs?: number): Promise<Lease> {
    return this.call("acquire-controller", ownerId, { sessionId, ...(leaseMs ? { leaseMs } : {}) });
  }
  renewController(ownerId: string, sessionId: string, token: string, leaseMs?: number): Promise<Lease> {
    return this.call("renew-controller", ownerId, { sessionId, token, ...(leaseMs ? { leaseMs } : {}) });
  }
  releaseController(ownerId: string, sessionId: string, token: string): Promise<void> {
    return this.call("release-controller", ownerId, { sessionId, token });
  }
  prepare(ownerId: string, sessionId: string, token: string): Promise<FixturePreparation> {
    return this.call("prepare", ownerId, { sessionId, token });
  }
  submit(ownerId: string, sessionId: string, token: string, attemptId: string): Promise<FixtureReceipt> {
    return this.call("submit", ownerId, { sessionId, token, attemptId });
  }
  findReceipt(ownerId: string, sessionId: string): Promise<FixtureReceipt | null> {
    return this.call("find-receipt", ownerId, { sessionId });
  }
  acquireHandoff(ownerId: string, sessionId: string, ttlMs?: number): Promise<Handoff> {
    return this.call("acquire-handoff", ownerId, { sessionId, ...(ttlMs ? { ttlMs } : {}) });
  }
  resolveSimulatedChallenge(ownerId: string, sessionId: string, token: string): Promise<{resolved: true; simulation: true}> {
    return this.call("resolve-simulated-challenge", ownerId, { sessionId, token });
  }
  releaseHandoff(ownerId: string, sessionId: string, token: string): Promise<void> {
    return this.call("release-handoff", ownerId, { sessionId, token });
  }
}

/** Durable workflow adapter. Each worker can construct a new instance; the owner
 * process and its Chromium contexts keep running. The checkpoint carries only a
 * session ID, never a Playwright handle or credential. */
export class RpcFixtureDriver implements FixtureDriver {
  constructor(private readonly client: FixtureBrowserOwnerClient, private readonly ownerId: string,
    private readonly fixtureBaseUrl: string) {
    new FixtureBrowserAdapter(fixtureBaseUrl);
  }

  private async session(application: FixtureApplication, allowRebuild: boolean): Promise<string> {
    const saved = application.checkpoint?.browserSessionId;
    if (typeof saved === "string") {
      try {
        const status = await this.client.status(this.ownerId, saved);
        if (status.applicationId === application.id) return saved;
      } catch { /* Expired browser: rebuild from the server-side fixture draft. */ }
    }
    if (!allowRebuild) throw new Error("Browser session expired; reprepare before submission");
    return (await this.client.open(this.ownerId, application)).id;
  }

  async prepare(application: FixtureApplication): Promise<FixturePreparation> {
    const sessionId = await this.session(application, true);
    const lease = await this.client.acquireController(this.ownerId, sessionId);
    try {
      const result = await this.client.prepare(this.ownerId, sessionId, lease.token);
      return { ...result, checkpoint: { ...result.checkpoint, browserSessionId: sessionId } };
    } finally {
      await this.client.releaseController(this.ownerId, sessionId, lease.token).catch(() => {});
    }
  }

  async submit(application: FixtureApplication, attemptId: string): Promise<FixtureReceipt> {
    const sessionId = await this.session(application, false);
    const lease = await this.client.acquireController(this.ownerId, sessionId);
    try { return await this.client.submit(this.ownerId, sessionId, lease.token, attemptId); }
    finally { await this.client.releaseController(this.ownerId, sessionId, lease.token).catch(() => {}); }
  }

  async findReceipt(application: FixtureApplication): Promise<FixtureReceipt | null> {
    const saved = application.checkpoint?.browserSessionId;
    if (typeof saved === "string") {
      try { return await this.client.findReceipt(this.ownerId, saved); }
      catch (error) {
        if (error instanceof Error && /unauthorized|outside this process scope/i.test(error.message)) throw error;
        // An expired browser is not needed for read-only fixture receipt lookup.
      }
    }
    return new FixtureBrowserAdapter(this.fixtureBaseUrl).findReceipt(application);
  }
}

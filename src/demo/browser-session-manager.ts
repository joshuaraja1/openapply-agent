import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import { launchBrowser, type BrowserRuntime } from "../browser/runtime.js";

type Controller = { token: string; fence: number; expiresAt: number };
type Handoff = { token: string; expiresAt: number };

interface Session {
  id: string;
  ownerId: string;
  applicationId: string;
  runtime: BrowserRuntime;
  page: Page;
  expiresAt: number;
  fence: number;
  controller?: Controller;
  handoff?: Handoff;
  busy: boolean;
}

export interface SessionLaunch {
  profileDirectory: string;
  headless?: boolean;
  serviceWorkers?: "block";
}

export interface SessionStatus {
  id: string;
  ownerId: string;
  applicationId: string;
  expiresAt: number;
  control: "free" | "worker" | "human";
  fence: number;
}

/** Local in-process browser owner. A hosted security boundary needs authenticated RPC. */
export class LocalBrowserSessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly opening = new Set<string>();
  private readonly closing = new Set<string>();

  constructor(
    private readonly launch: (options: SessionLaunch) => Promise<BrowserRuntime> = launchBrowser,
    private readonly now: () => number = Date.now,
    private readonly maximumSessions = 4,
    private readonly sessionTtlMs = 30 * 60_000,
  ) {
    if (!Number.isSafeInteger(maximumSessions) || maximumSessions < 1
      || !Number.isSafeInteger(sessionTtlMs) || sessionTtlMs < 1) {
      throw new Error("Invalid browser session budget");
    }
  }

  async open(ownerId: string, applicationId: string, options: SessionLaunch): Promise<SessionStatus> {
    if (!ownerId || !applicationId) throw new Error("Session owner and application are required");
    await this.sweepExpired();
    if (this.sessions.size + this.opening.size >= this.maximumSessions) {
      throw new Error("Parked browser session cap reached");
    }
    const id = randomUUID();
    this.opening.add(id);
    let runtime: BrowserRuntime | undefined;
    try {
      runtime = await this.launch(options);
      const page = await runtime.context.newPage();
      const session: Session = { id, ownerId, applicationId, runtime, page,
        expiresAt: this.now() + this.sessionTtlMs, fence: 0, busy: false };
      this.sessions.set(id, session);
      return this.status(ownerId, id);
    } catch (error) {
      await runtime?.close().catch(() => {});
      throw error;
    } finally {
      this.opening.delete(id);
    }
  }

  status(ownerId: string, id: string): SessionStatus {
    const session = this.get(ownerId, id);
    this.expireControl(session);
    return { id, ownerId: session.ownerId, applicationId: session.applicationId,
      expiresAt: session.expiresAt, control: session.handoff ? "human" : session.controller ? "worker" : "free",
      fence: session.fence };
  }

  acquireController(ownerId: string, id: string, leaseMs = 30_000): Controller {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("Invalid controller lease");
    const session = this.get(ownerId, id);
    this.expireControl(session);
    if (session.busy || session.handoff || session.controller) throw new Error("Browser session is controlled");
    session.fence += 1;
    session.controller = { token: randomUUID(), fence: session.fence,
      expiresAt: Math.min(session.expiresAt, this.now() + leaseMs) };
    return { ...session.controller };
  }

  renewController(ownerId: string, id: string, token: string, leaseMs = 30_000): Controller {
    const session = this.assertController(ownerId, id, token);
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new Error("Invalid controller lease");
    session.controller!.expiresAt = Math.min(session.expiresAt, this.now() + leaseMs);
    return { ...session.controller! };
  }

  releaseController(ownerId: string, id: string, token: string): void {
    const session = this.assertController(ownerId, id, token);
    delete session.controller;
  }

  /** Every browser action must cross this boundary; a stale worker cannot use a saved Page. */
  async runAction<T>(ownerId: string, id: string, token: string,
    action: (page: Page) => Promise<T>): Promise<T> {
    return this.runContextAction(ownerId, id, token, async (_context, page) => action(page));
  }

  async runContextAction<T>(ownerId: string, id: string, token: string,
    action: (context: BrowserContext, page: Page) => Promise<T>): Promise<T> {
    const session = this.assertController(ownerId, id, token);
    if (session.busy) throw new Error("Browser session action is in progress");
    session.busy = true;
    try {
      const result = await action(session.runtime.context, session.page);
      this.assertController(ownerId, id, token);
      return result;
    } finally {
      session.busy = false;
    }
  }

  acquireHandoff(ownerId: string, id: string, ttlMs = 5 * 60_000): Handoff {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new Error("Invalid handoff TTL");
    const session = this.get(ownerId, id);
    this.expireControl(session);
    if (session.busy || session.controller || session.handoff) throw new Error("Browser session is controlled");
    session.fence += 1;
    session.handoff = { token: randomUUID(), expiresAt: Math.min(session.expiresAt, this.now() + ttlMs) };
    return { ...session.handoff };
  }

  async runHandoffAction<T>(ownerId: string, id: string, token: string,
    action: (page: Page) => Promise<T>): Promise<T> {
    const session = this.assertHandoff(ownerId, id, token);
    if (session.busy) throw new Error("Browser session action is in progress");
    session.busy = true;
    try {
      const result = await action(session.page);
      this.assertHandoff(ownerId, id, token);
      return result;
    } finally {
      session.busy = false;
    }
  }

  releaseHandoff(ownerId: string, id: string, token: string): void {
    const session = this.assertHandoff(ownerId, id, token);
    delete session.handoff;
  }

  /** Validate human control again immediately before its bounded browser action. */
  assertHandoffActive(ownerId: string, id: string, token: string): void {
    this.assertHandoff(ownerId, id, token);
  }

  async close(ownerId: string, id: string): Promise<void> {
    const session = this.get(ownerId, id);
    if (session.busy || this.closing.has(id)) throw new Error("Browser session action is in progress");
    this.closing.add(id);
    try {
      await session.runtime.close();
      this.sessions.delete(id);
    } finally { this.closing.delete(id); }
  }

  /** Expiry removes only the live browser; durable workflow/checkpoint data lives elsewhere. */
  async sweepExpired(): Promise<string[]> {
    const expired = [...this.sessions.values()].filter(s => s.expiresAt <= this.now()
      && !s.busy && !this.closing.has(s.id));
    const closed: string[] = [];
    for (const session of expired) {
      this.closing.add(session.id);
      try {
        await session.runtime.close();
        this.sessions.delete(session.id);
        closed.push(session.id);
      } finally { this.closing.delete(session.id); }
    }
    return closed;
  }

  private get(ownerId: string, id: string): Session {
    const session = this.sessions.get(id);
    if (!session || session.ownerId !== ownerId) throw new Error("Browser session not found");
    if (session.expiresAt <= this.now()) throw new Error("Browser session expired");
    return session;
  }

  private expireControl(session: Session): void {
    if (session.controller && session.controller.expiresAt <= this.now()) delete session.controller;
    if (session.handoff && session.handoff.expiresAt <= this.now()) delete session.handoff;
  }

  private assertController(ownerId: string, id: string, token: string): Session {
    const session = this.get(ownerId, id);
    this.expireControl(session);
    if (!session.controller || session.controller.token !== token || session.controller.fence !== session.fence) {
      throw new Error("Stale browser controller");
    }
    return session;
  }

  private assertHandoff(ownerId: string, id: string, token: string): Session {
    const session = this.get(ownerId, id);
    this.expireControl(session);
    if (!session.handoff || session.handoff.token !== token) throw new Error("Handoff access expired or revoked");
    return session;
  }
}

import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { VerificationService } from "../auth/verification-service.js";

/** Local fixture workflow only. Production uses the cloud run ledger and browser task. */
export type DemoStage = "QUEUED" | "PREPARING" | "WAITING_HUMAN" | "WAITING_EMAIL" | "READY_TO_SUBMIT"
  | "SUBMITTING" | "SUBMISSION_UNKNOWN" | "SUBMITTED" | "CANCELLED";

export interface FixtureApplication {
  id: string;
  jobId: string;
  applicant: { name: string; email: string };
  resumePath: string;
  accountKey?: string;
  checkpoint?: Record<string, unknown>;
}

export interface FixtureReceipt { receiptId: string; jobId: string; confirmationUrl: string }

export interface FixtureDriver {
  prepare(application: FixtureApplication): Promise<
    { kind: "waiting-human"; blocker: string; checkpoint: Record<string, unknown> }
    | { kind: "waiting-email"; checkpoint: Record<string, unknown> }
    | { kind: "ready"; checkpoint: Record<string, unknown> }
  >;
  requestVerification?(application: FixtureApplication, requestId: string): Promise<void>;
  completeVerification?(application: FixtureApplication, code: string): Promise<void>;
  submit(application: FixtureApplication, attemptId: string,
    beforeFinalClick: () => void): Promise<FixtureReceipt>;
  findReceipt(application: FixtureApplication): Promise<FixtureReceipt | null>;
}

export interface DemoApplicationRecord extends FixtureApplication {
  userId: string;
  stage: DemoStage;
  blocker?: string;
  interventionId?: string;
  attemptId?: string;
  receipt?: FixtureReceipt;
  leaseEpoch: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  version: number;
}

interface DbApplicationRow {
  id: string; user_id: string; job_id: string; account_key: string; applicant_json: string; resume_path: string;
  stage: DemoStage; checkpoint_json: string; blocker: string | null; intervention_id: string | null;
  attempt_id: string | null; receipt_json: string | null; lease_epoch: number;
  lease_owner: string | null; lease_expires_at: number | null; version: number;
}

function parseRow(row: DbApplicationRow): DemoApplicationRecord {
  return {
    id: row.id, userId: row.user_id, jobId: row.job_id,
    applicant: JSON.parse(row.applicant_json) as FixtureApplication["applicant"],
    resumePath: row.resume_path, accountKey: row.account_key,
    checkpoint: JSON.parse(row.checkpoint_json) as Record<string, unknown>,
    stage: row.stage, leaseEpoch: row.lease_epoch, version: row.version,
    ...(row.blocker ? { blocker: row.blocker } : {}),
    ...(row.intervention_id ? { interventionId: row.intervention_id } : {}),
    ...(row.attempt_id ? { attemptId: row.attempt_id } : {}),
    ...(row.receipt_json ? { receipt: JSON.parse(row.receipt_json) as FixtureReceipt } : {}),
    ...(row.lease_owner ? { leaseOwner: row.lease_owner } : {}),
    ...(row.lease_expires_at ? { leaseExpiresAt: row.lease_expires_at } : {}),
  };
}

function asDriverInput(record: DemoApplicationRecord): FixtureApplication {
  return { id: record.id, jobId: record.jobId, applicant: record.applicant,
    resumePath: record.resumePath, ...(record.checkpoint ? { checkpoint: record.checkpoint } : {}) };
}

/** SQLite journal. One process may die and a new process can reopen the same database. */
export class LocalDemoWorkflow {
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS demo_applications (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, job_id TEXT NOT NULL, account_key TEXT NOT NULL,
        applicant_json TEXT NOT NULL, resume_path TEXT NOT NULL,
        stage TEXT NOT NULL, checkpoint_json TEXT NOT NULL DEFAULT '{}',
        blocker TEXT, intervention_id TEXT, attempt_id TEXT, receipt_json TEXT,
        lease_epoch INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_expires_at INTEGER,
        version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL,
        UNIQUE(user_id, job_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS demo_submission_attempts (
        id TEXT PRIMARY KEY, application_id TEXT NOT NULL UNIQUE REFERENCES demo_applications(id),
        stage TEXT NOT NULL, started_at TEXT NOT NULL, receipt_json TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS demo_events (
        event_id TEXT PRIMARY KEY, application_id TEXT NOT NULL REFERENCES demo_applications(id),
        kind TEXT NOT NULL, created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS demo_user_controls (
        user_id TEXT PRIMARY KEY, dispatch_enabled INTEGER NOT NULL DEFAULT 1,
        revoked INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      ) STRICT;`);
  }

  close(): void { this.db.close(); }

  private control(userId: string): { dispatch_enabled: number; revoked: number } | undefined {
    return this.db.prepare("SELECT dispatch_enabled,revoked FROM demo_user_controls WHERE user_id=?")
      .get(userId) as { dispatch_enabled: number; revoked: number } | undefined;
  }

  dispatchStatus(userId: string): "running" | "paused" | "revoked" {
    if (!userId) throw new Error("Missing user ID");
    const control = this.control(userId);
    return control?.revoked ? "revoked" : control?.dispatch_enabled === 0 ? "paused" : "running";
  }

  /** Pausing persists across workers and only stops new work at a safe boundary. */
  pauseUser(userId: string): void {
    if (!userId) throw new Error("Missing user ID");
    this.db.prepare(`INSERT INTO demo_user_controls(user_id,dispatch_enabled,revoked,updated_at)
      VALUES (?,0,0,?) ON CONFLICT(user_id) DO UPDATE SET dispatch_enabled=0,updated_at=excluded.updated_at`)
      .run(userId, new Date().toISOString());
  }

  resumeUser(userId: string): void {
    if (!userId) throw new Error("Missing user ID");
    const updated = this.db.prepare(`UPDATE demo_user_controls SET dispatch_enabled=1,updated_at=?
      WHERE user_id=? AND revoked=0`).run(new Date().toISOString(), userId);
    if (updated.changes !== 1) throw new Error("User is revoked or not paused");
  }

  /** Revoke unstarted work; an already committed submit intent remains for reconciliation. */
  revokeUser(userId: string): void {
    if (!userId) throw new Error("Missing user ID");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO demo_user_controls(user_id,dispatch_enabled,revoked,updated_at)
        VALUES (?,0,1,?) ON CONFLICT(user_id) DO UPDATE SET
        dispatch_enabled=0,revoked=1,updated_at=excluded.updated_at`).run(userId, now);
      this.db.prepare(`UPDATE demo_applications SET stage='CANCELLED',lease_owner=NULL,lease_expires_at=NULL,
        blocker='User revoked permission',version=version+1,updated_at=?
        WHERE user_id=? AND stage IN ('QUEUED','PREPARING','WAITING_HUMAN','WAITING_EMAIL','READY_TO_SUBMIT')`)
        .run(now, userId);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  enqueue(userId: string, application: FixtureApplication): DemoApplicationRecord {
    if (!userId || !application.id || !application.jobId || !application.applicant.name
      || !application.applicant.email || !application.resumePath) throw new Error("Incomplete fixture application");
    if (this.control(userId)?.revoked) throw new Error("User revoked permission");
    this.db.prepare(`INSERT INTO demo_applications
      (id,user_id,job_id,account_key,applicant_json,resume_path,stage,checkpoint_json,updated_at)
      VALUES (?,?,?,?,?,?,'QUEUED',?,?)`).run(application.id, userId, application.jobId,
      application.accountKey ?? `${userId}:fixture-ats`, JSON.stringify(application.applicant), application.resumePath,
      JSON.stringify(application.checkpoint ?? {}), new Date().toISOString());
    return this.get(application.id)!;
  }

  get(id: string): DemoApplicationRecord | undefined {
    const row = this.db.prepare("SELECT * FROM demo_applications WHERE id=?")
      .get(id) as unknown as DbApplicationRow | undefined;
    return row ? parseRow(row) : undefined;
  }

  /** A spoken skip may only stop work that has not begun a submit attempt. */
  skipQueued(userId: string, id: string): DemoApplicationRecord {
    if (!userId || !id) throw new Error("Missing skip identity");
    const changed = this.db.prepare(`UPDATE demo_applications SET stage='CANCELLED',
      blocker='Skipped by job seeker',lease_owner=NULL,lease_expires_at=NULL,
      version=version+1,updated_at=? WHERE id=? AND user_id=?
      AND stage IN ('QUEUED','WAITING_HUMAN','WAITING_EMAIL')
      AND attempt_id IS NULL`).run(new Date().toISOString(), id, userId);
    if (changed.changes !== 1) throw new Error("Application cannot be skipped at this stage");
    return this.get(id)!;
  }

  list(): DemoApplicationRecord[] {
    return (this.db.prepare("SELECT * FROM demo_applications ORDER BY id").all() as unknown as DbApplicationRow[])
      .map(parseRow);
  }

  /** Waiting applications are never claimed, so they cannot block runnable work. */
  claimNext(workerId: string, now = Date.now(), leaseMs = 30_000): DemoApplicationRecord | undefined {
    if (!workerId || leaseMs < 1000) throw new Error("Invalid worker lease");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare(`SELECT a.* FROM demo_applications a
        WHERE (a.stage='QUEUED' OR (a.stage IN ('PREPARING','READY_TO_SUBMIT')
          AND (a.lease_expires_at IS NULL OR a.lease_expires_at<=?)))
        AND NOT EXISTS (SELECT 1 FROM demo_user_controls control WHERE control.user_id=a.user_id
          AND (control.dispatch_enabled=0 OR control.revoked=1))
        AND NOT EXISTS (SELECT 1 FROM demo_applications running
          WHERE running.account_key=a.account_key AND running.id<>a.id
          AND ((running.stage IN ('PREPARING','READY_TO_SUBMIT','WAITING_EMAIL')
            AND running.lease_expires_at>?)
            OR running.stage='SUBMITTING'))
        ORDER BY a.updated_at, a.id LIMIT 1`).get(now, now) as unknown as DbApplicationRow | undefined;
      if (!row) { this.db.exec("COMMIT"); return undefined; }
      this.db.prepare(`UPDATE demo_applications SET stage=?, lease_epoch=lease_epoch+1,
        lease_owner=?, lease_expires_at=?, version=version+1,updated_at=? WHERE id=?`)
        .run(row.stage === "READY_TO_SUBMIT" ? "READY_TO_SUBMIT" : "PREPARING",
          workerId, now + leaseMs, new Date(now).toISOString(), row.id);
      this.db.exec("COMMIT");
      return this.get(row.id);
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private assertLease(id: string, owner: string, epoch: number): DemoApplicationRecord {
    const record = this.get(id);
    if (!record || record.leaseOwner !== owner || record.leaseEpoch !== epoch
      || (record.leaseExpiresAt ?? 0) <= Date.now()) throw new Error("Stale workflow lease");
    return record;
  }

  /** A prepare step may be retried after a crash because it cannot submit externally. */
  async prepareClaimed(id: string, owner: string, epoch: number, driver: FixtureDriver): Promise<DemoApplicationRecord> {
    const record = this.assertLease(id, owner, epoch);
    if (record.stage !== "PREPARING") throw new Error("Application is not preparing");
    const outcome = await driver.prepare(asDriverInput(record));
    this.assertLease(id, owner, epoch);
    if (this.control(record.userId)?.dispatch_enabled === 0) {
      this.db.prepare(`UPDATE demo_applications SET stage='QUEUED',checkpoint_json=?,
        lease_owner=NULL,lease_expires_at=NULL,version=version+1,updated_at=?
        WHERE id=? AND stage='PREPARING' AND lease_owner=? AND lease_epoch=?`)
        .run(JSON.stringify(outcome.checkpoint), new Date().toISOString(), id, owner, epoch);
      return this.get(id)!;
    }
    const stage = outcome.kind === "waiting-human" ? "WAITING_HUMAN"
      : outcome.kind === "waiting-email" ? "WAITING_EMAIL" : "READY_TO_SUBMIT";
    const interventionId = outcome.kind === "waiting-human" ? randomUUID() : null;
    const checkpoint = outcome.kind === "waiting-email"
      ? { ...outcome.checkpoint, emailRequestedAt: new Date().toISOString(),
        emailRequestId: randomUUID() } : outcome.checkpoint;
    this.db.prepare(`UPDATE demo_applications SET stage=?, checkpoint_json=?, blocker=?, intervention_id=?,
      lease_owner=CASE WHEN ? IN ('WAITING_HUMAN','WAITING_EMAIL') THEN NULL ELSE lease_owner END,
      lease_expires_at=CASE WHEN ? IN ('WAITING_HUMAN','WAITING_EMAIL') THEN NULL ELSE lease_expires_at END,
      version=version+1,updated_at=?
      WHERE id=? AND lease_owner=? AND lease_epoch=? AND stage='PREPARING'`)
      .run(stage, JSON.stringify(checkpoint), outcome.kind === "waiting-human" ? outcome.blocker : null,
        interventionId, stage, stage, new Date().toISOString(), id, owner, epoch);
    return this.get(id)!;
  }

  /** Idempotent recovery step: registry entry exists before the fixture sends the message. */
  async startEmail(id: string, verification: VerificationService, driver: FixtureDriver): Promise<void> {
    const record = this.get(id);
    if (!record || record.stage !== "WAITING_EMAIL") return;
    if (this.control(record.userId)?.dispatch_enabled === 0) return;
    const requestedAt = record.checkpoint?.emailRequestedAt;
    const requestId = record.checkpoint?.emailRequestId;
    if (typeof requestedAt !== "string" || typeof requestId !== "string"
      || !driver.requestVerification) throw new Error("Fixture email checkpoint is incomplete");
    await verification.register({ id: requestId, tenantId: record.userId,
      applicationId: id, accountEmail: record.applicant.email, company: "Fictional Works",
      portalHost: "fictional-works.example", purpose: "application email verification",
      requestedAt, expiresAt: new Date(Date.parse(requestedAt) + 300_000).toISOString(),
      allowedSenderDomains: ["fictional-works.example"], correlationTag: `req-${id}-${requestId}` });
    if (Date.parse(requestedAt) + 300_000 < Date.now()) return;
    await driver.requestVerification(asDriverInput(record), requestId);
  }

  /** Polling a mailbox does not hold a worker lease. A ready code gets a fenced lease. */
  async resumeEmail(id: string, verification: VerificationService, driver: FixtureDriver,
    owner: string): Promise<DemoApplicationRecord> {
    const initial = this.get(id);
    if (!initial || initial.stage !== "WAITING_EMAIL") throw new Error("No waiting email application");
    const requestId = initial.checkpoint?.emailRequestId;
    if (typeof requestId !== "string" || !driver.completeVerification)
      throw new Error("Fixture email checkpoint is incomplete");
    await verification.reconcile(new Date().toISOString());
    const request = await verification.status(requestId, initial.userId, id);
    if (request.status === "expired" || request.status === "ambiguous") {
      const changed = this.db.prepare(`UPDATE demo_applications SET stage='WAITING_HUMAN',blocker=?,intervention_id=?,
        version=version+1,updated_at=? WHERE id=? AND stage='WAITING_EMAIL'
        AND lease_epoch=? AND (lease_owner IS NULL OR lease_expires_at<=?)`)
        .run(request.status === "expired" ? "Email code expired" : "Ambiguous email verification",
          randomUUID(), new Date().toISOString(), id, initial.leaseEpoch, Date.now());
      if (changed.changes === 0) return this.get(id)!;
      return this.get(id)!;
    }
    if (request.status !== "ready") return initial;
    const claimed = this.claimEmail(id, owner);
    if (!claimed) return this.get(id)!;
    const code = await verification.readyCode(requestId, claimed.userId, id);
    if (!code) throw new Error("Ready verification code expired");
    await driver.completeVerification(asDriverInput(claimed), code);
    this.assertLease(id, owner, claimed.leaseEpoch);
    this.db.prepare(`UPDATE demo_applications SET stage='READY_TO_SUBMIT',blocker=NULL,
      version=version+1,updated_at=? WHERE id=? AND stage='WAITING_EMAIL'
      AND lease_owner=? AND lease_epoch=?`).run(new Date().toISOString(), id, owner, claimed.leaseEpoch);
    // The browser may accept the code before this worker dies. Persist the
    // verified step first; the mailbox claim stays restricted to this request.
    // A missed consumption is cleared by mailbox expiry reconciliation.
    await verification.consume(requestId, claimed.userId, id);
    return this.get(id)!;
  }

  private claimEmail(id: string, owner: string, now = Date.now()): DemoApplicationRecord | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const record = this.get(id);
      if (!record || record.stage !== "WAITING_EMAIL"
        || (record.leaseExpiresAt ?? 0) > now) { this.db.exec("COMMIT"); return undefined; }
      if (this.control(record.userId)?.dispatch_enabled === 0) {
        this.db.exec("COMMIT"); return undefined;
      }
      const conflict = this.db.prepare(`SELECT 1 FROM demo_applications WHERE id<>? AND account_key=?
        AND (stage='SUBMITTING' OR (stage IN ('PREPARING','READY_TO_SUBMIT','WAITING_EMAIL')
          AND lease_expires_at>?)) LIMIT 1`).get(id, record.accountKey!, now);
      if (conflict) { this.db.exec("COMMIT"); return undefined; }
      this.db.prepare(`UPDATE demo_applications SET lease_owner=?,lease_epoch=lease_epoch+1,
        lease_expires_at=?,version=version+1,updated_at=? WHERE id=? AND stage='WAITING_EMAIL'`)
        .run(owner, now + 30_000, new Date(now).toISOString(), id);
      this.db.exec("COMMIT");
      return this.get(id);
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  /** Idempotent event ID and exact intervention identity protect late handoff events. */
  resumeHuman(id: string, interventionId: string, eventId: string): DemoApplicationRecord {
    const record = this.get(id);
    const priorEvent = this.db.prepare(`SELECT application_id FROM demo_events WHERE event_id=? AND kind='handoff-complete'`)
      .get(eventId) as { application_id: string } | undefined;
    if (priorEvent) {
      if (priorEvent.application_id !== id) throw new Error("Handoff event belongs to a different application");
      return record!;
    }
    if (!record || record.stage !== "WAITING_HUMAN" || record.interventionId !== interventionId)
      throw new Error("No matching human intervention");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO demo_events(event_id,application_id,kind,created_at)
        VALUES (?,?,?,?)`).run(eventId, id, "handoff-complete", new Date().toISOString());
      if (inserted.changes === 1) this.db.prepare(`UPDATE demo_applications SET stage='QUEUED',
        blocker=NULL,intervention_id=NULL,version=version+1,updated_at=? WHERE id=? AND stage='WAITING_HUMAN'`)
        .run(new Date().toISOString(), id);
      this.db.exec("COMMIT");
      return this.get(id)!;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  /** The attempt is committed before any external click; an interrupted call is never retried blindly. */
  async submitReady(id: string, owner: string, epoch: number, driver: FixtureDriver): Promise<DemoApplicationRecord> {
    this.db.exec("BEGIN IMMEDIATE");
    let record: DemoApplicationRecord;
    let attemptId: string;
    try {
      record = this.assertLease(id, owner, epoch);
      if (record.stage !== "READY_TO_SUBMIT" || record.attemptId)
        throw new Error("Application is not ready for its first submit attempt");
      if (this.control(record.userId)?.dispatch_enabled === 0)
        throw new Error("User dispatch paused or revoked");
      attemptId = randomUUID();
      this.db.prepare(`INSERT INTO demo_submission_attempts(id,application_id,stage,started_at)
        VALUES (?,?,'started',?)`).run(attemptId, id, new Date().toISOString());
      this.db.prepare(`UPDATE demo_applications SET stage='SUBMITTING',attempt_id=?,
        lease_owner=NULL,lease_expires_at=NULL,version=version+1,updated_at=? WHERE id=?`)
        .run(attemptId, new Date().toISOString(), id);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    try {
      const receipt = await driver.submit(asDriverInput(record), attemptId, () => {
        if (this.control(record.userId)?.dispatch_enabled === 0)
          throw new Error("User dispatch paused or revoked before final click");
        const current = this.get(id);
        if (current?.stage !== "SUBMITTING" || current.attemptId !== attemptId)
          throw new Error("Submit intent changed before final click");
      });
      return this.confirm(id, receipt);
    } catch {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const changed = this.db.prepare(`UPDATE demo_applications SET stage='SUBMISSION_UNKNOWN',
          version=version+1,updated_at=? WHERE id=? AND stage='SUBMITTING' AND attempt_id=?
          AND EXISTS (SELECT 1 FROM demo_submission_attempts WHERE id=? AND stage='started')`)
          .run(new Date().toISOString(), id, attemptId, attemptId);
        if (changed.changes === 1) this.db.prepare(`UPDATE demo_submission_attempts SET stage='unknown'
          WHERE id=? AND stage='started'`).run(attemptId);
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      return this.get(id)!;
    }
  }

  /** A receipt must identify the exact fixture job; ambiguous evidence stays uncertain. */
  confirm(id: string, receipt: FixtureReceipt): DemoApplicationRecord {
    const record = this.get(id);
    if (!record || !record.attemptId || !["SUBMITTING", "SUBMISSION_UNKNOWN"].includes(record.stage))
      throw new Error("No pending submission attempt");
    let confirmation: URL | undefined;
    try { confirmation = new URL(receipt.confirmationUrl); } catch { /* invalid receipt */ }
    if (!receipt.receiptId || receipt.jobId !== record.jobId || !confirmation
      || confirmation.protocol !== "http:" || confirmation.hostname !== "127.0.0.1"
      || !confirmation.port || confirmation.username || confirmation.password
      || confirmation.pathname !== `/apply/${encodeURIComponent(record.jobId)}/confirmation`
      || confirmation.searchParams.get("applicationId") !== record.id)
      throw new Error("Receipt does not prove this fixture job");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`UPDATE demo_submission_attempts SET stage='confirmed',receipt_json=? WHERE id=?`)
        .run(JSON.stringify(receipt), record.attemptId);
      this.db.prepare(`UPDATE demo_applications SET stage='SUBMITTED',receipt_json=?,
        version=version+1,updated_at=? WHERE id=?`)
        .run(JSON.stringify(receipt), new Date().toISOString(), id);
      this.db.exec("COMMIT");
      return this.get(id)!;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  async reconcile(id: string, driver: FixtureDriver): Promise<DemoApplicationRecord> {
    const record = this.get(id);
    if (!record || !record.attemptId || !["SUBMITTING", "SUBMISSION_UNKNOWN"].includes(record.stage))
      throw new Error("No uncertain submission to reconcile");
    const receipt = await driver.findReceipt(asDriverInput(record));
    if (receipt) return this.confirm(id, receipt);
    this.db.prepare(`UPDATE demo_applications SET stage='SUBMISSION_UNKNOWN',
      version=version+1,updated_at=? WHERE id=? AND stage='SUBMITTING'`)
      .run(new Date().toISOString(), id);
    return this.get(id)!;
  }
}

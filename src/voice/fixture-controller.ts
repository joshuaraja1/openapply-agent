import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { z } from "zod";
import { LocalDemoWorkflow, type DemoApplicationRecord } from "../demo/local-workflow.js";

// The fixture contract is deliberately narrower than the hosted API. A model may
// choose a typed action, but it never receives an applicant profile or a submit tool.
export const voiceAction = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("status") }),
  z.strictObject({ type: z.literal("find_roles") }),
  z.strictObject({ type: z.literal("explain_role"), applicationId: z.string().min(1).max(80) }),
  z.strictObject({ type: z.literal("review_draft"), applicationId: z.string().min(1).max(80) }),
  z.strictObject({ type: z.literal("update_search"), remote: z.boolean().nullable(),
    chicagoHybrid: z.boolean().nullable() }),
  z.strictObject({ type: z.literal("skip_role"), applicationId: z.string().min(1).max(80) }),
  z.strictObject({ type: z.literal("pause") }),
  z.strictObject({ type: z.literal("resume") }),
  z.strictObject({ type: z.literal("cancel") }),
]);
export type VoiceAction = z.infer<typeof voiceAction>;
export interface VoicePlanner {
  decide(utterance: string, context: { runId: string; applications: Array<{
    id: string; jobId: string; stage: string }>; remote: boolean; chicagoHybrid: boolean }): Promise<VoiceAction>;
}
export interface VoiceReply { runId: string; action: VoiceAction["type"]; spoken: string;
  applications: Array<{ id: string; stage: string }>; }
interface SessionRow { run_id: string; user_id: string; remote: number;
  chicago_hybrid: number; cancelled: number; turn: number; }

/** Durable fictional voice-command adapter. The cloud version must use tenant-scoped storage. */
export class FixtureVoiceController {
  private readonly db: DatabaseSync;
  private readonly workflow: LocalDemoWorkflow;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS fixture_voice_sessions (
        run_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,remote INTEGER NOT NULL DEFAULT 0,
        chicago_hybrid INTEGER NOT NULL DEFAULT 0,cancelled INTEGER NOT NULL DEFAULT 0,
        turn INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE IF NOT EXISTS fixture_voice_actions (
        run_id TEXT NOT NULL,turn INTEGER NOT NULL,action TEXT NOT NULL,
        application_id TEXT,created_at TEXT NOT NULL,
        PRIMARY KEY(run_id,turn)) STRICT;`);
    this.workflow = new LocalDemoWorkflow(path);
  }
  close(): void { this.workflow.close(); this.db.close(); }
  start(userId: string, runId = randomUUID()): string {
    if (!userId || !runId) throw new Error("Missing voice run identity");
    this.db.prepare(`INSERT INTO fixture_voice_sessions(run_id,user_id) VALUES (?,?)`).run(runId, userId);
    return runId;
  }
  private session(runId: string): SessionRow {
    const row = this.db.prepare(`SELECT * FROM fixture_voice_sessions WHERE run_id=?`).get(runId) as SessionRow | undefined;
    if (!row) throw new Error("Unknown voice run");
    return row;
  }
  private applications(userId: string): DemoApplicationRecord[] {
    return this.workflow.list().filter(item => item.userId === userId);
  }
  private owned(userId: string, id: string): DemoApplicationRecord {
    const record = this.workflow.get(id);
    if (!record || record.userId !== userId) throw new Error("Application not found in this run");
    return record;
  }
  async hear(runId: string, utterance: string, planner: VoicePlanner): Promise<VoiceReply> {
    if (!utterance.trim() || utterance.length > 2000) throw new Error("Invalid voice turn");
    const session = this.session(runId);
    // The planner receives identifiers and public workflow stages only, never the
    // applicant name, email, résumé path, browser session, or raw facts.
    const context = { runId, applications: this.applications(session.user_id).map(item => ({
      id: item.id, jobId: item.jobId, stage: item.stage })),
    remote: Boolean(session.remote), chicagoHybrid: Boolean(session.chicago_hybrid) };
    return this.execute(runId, voiceAction.parse(await planner.decide(utterance, context)));
  }
  execute(runId: string, input: VoiceAction): VoiceReply {
    const action = voiceAction.parse(input);
    const session = this.session(runId);
    if (session.cancelled && action.type !== "status") throw new Error("Voice run is cancelled");
    const items = this.applications(session.user_id);
    let spoken: string;
    switch (action.type) {
      case "status": {
        const dispatch = this.workflow.dispatchStatus(session.user_id);
        spoken = `Dispatch is ${dispatch}. ${items.length
          ? items.map(item => `${item.id}: ${item.stage}`).join(". ")
          : "No fictional applications are in this run."}`;
        break;
      }
      case "find_roles": {
        spoken = items.length ? `I found ${items.length} fictional roles: ${items.map(item => item.jobId).join(", ")}.`
          : "No fictional roles are available.";
        break;
      }
      case "explain_role": {
        const item = this.owned(session.user_id, action.applicationId);
        spoken = `${item.jobId} is a fictional test role. The fixture has no verified match score, so I cannot rank it as a real job.`;
        break;
      }
      case "review_draft": {
        const item = this.owned(session.user_id, action.applicationId);
        spoken = existsSync(item.resumePath)
          ? `The fictional résumé for ${item.jobId} exists. Review it in the demo dashboard before any submission.`
          : `The fictional résumé for ${item.jobId} has not been rendered yet.`;
        break;
      }
      case "update_search": {
        this.db.prepare(`UPDATE fixture_voice_sessions SET remote=COALESCE(?,remote),
          chicago_hybrid=COALESCE(?,chicago_hybrid) WHERE run_id=?`).run(
          action.remote === null ? null : Number(action.remote),
          action.chicagoHybrid === null ? null : Number(action.chicagoHybrid), runId);
        const updated = this.session(runId);
        spoken = `Search preferences saved. Remote: ${updated.remote ? "on" : "off"}. Chicago hybrid: ${updated.chicago_hybrid ? "on" : "off"}.`;
        break;
      }
      case "skip_role": {
        this.owned(session.user_id, action.applicationId);
        this.workflow.skipQueued(session.user_id, action.applicationId);
        spoken = `Skipped ${action.applicationId} before a submission attempt.`;
        break;
      }
      case "pause": {
        this.workflow.pauseUser(session.user_id);
        spoken = "New application work is paused. An in-flight submission must be reconciled before its outcome is reported.";
        break;
      }
      case "resume": {
        this.workflow.resumeUser(session.user_id);
        spoken = "New application work may resume. A human handoff still needs its own completion signal.";
        break;
      }
      case "cancel": {
        this.workflow.revokeUser(session.user_id);
        this.db.prepare(`UPDATE fixture_voice_sessions SET cancelled=1 WHERE run_id=?`).run(runId);
        spoken = "The fictional run was cancelled. Any in-flight submission remains subject to receipt reconciliation.";
        break;
      }
    }
    // Store only the typed action and safe fixture identifier. Raw speech is not retained.
    this.db.prepare(`UPDATE fixture_voice_sessions SET turn=turn+1 WHERE run_id=?`).run(runId);
    const turn = this.session(runId).turn;
    this.db.prepare(`INSERT INTO fixture_voice_actions(run_id,turn,action,application_id,created_at)
      VALUES (?,?,?,?,?)`).run(runId, turn, action.type,
        "applicationId" in action ? action.applicationId : null, new Date().toISOString());
    return { runId, action: action.type, spoken,
      applications: this.applications(session.user_id).map(item => ({ id: item.id, stage: item.stage })) };
  }
}

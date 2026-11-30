import { isIP } from "node:net";
import { encodeHostedHandoff, verifyExactHostBrowserState, type HostedHandoffState } from "./hosted-handoff-state.js";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_BYTES = 128 * 1024;
const MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const SITE_DRAFT_LIFETIME_MS = 24 * 60 * 60 * 1000;
const ECS_TASK = /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/;
export type SiteSessionDraft = Pick<HostedHandoffState,
  "runId" | "job" | "formUrl" | "resumeSha256" | "formManifestHash" | "textEdits"> & {
    sourceTaskArn: string; sourceHandoffId: string;
  };

/** Portable credentials captured only after an explicit, authenticated save action.
 * This is a site login, never evidence that a job application was submitted. */
export interface HostedSiteSession {
  version: 1;
  candidateId: string;
  artifactId: string;
  siteHost: string;
  capturedAt: string;
  expiresAt: string;
  browserState: { cookies: unknown[]; origins: unknown[] };
  draft?: SiteSessionDraft;
}

export function siteSessionHandoff(session: HostedSiteSession): HostedHandoffState | undefined {
  const draft = session.draft;
  if (!draft) return undefined;
  return { version: 1, candidateId: session.candidateId, runId: draft.runId,
    job: draft.job, formUrl: draft.formUrl, resumeSha256: draft.resumeSha256,
    ...(draft.formManifestHash === undefined ? {} : { formManifestHash: draft.formManifestHash }),
    ...(draft.textEdits === undefined ? {} : { textEdits: draft.textEdits }),
    capturedAt: session.capturedAt, blockerCodes: ["user-draft"], browserState: session.browserState };
}

export function canonicalSiteHost(host: string): string {
  if (typeof host !== "string" || host.length > 253 || host !== host.toLowerCase()
    || !/^[a-z0-9.-]+$/.test(host) || !host.includes(".") || isIP(host)
    || host.endsWith(".local") || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new Error("Site session host is invalid");
  }
  const url = new URL(`https://${host}/`);
  if (url.hostname !== host || url.port || host.split(".").some(label =>
    !label || label.length > 63 || label.startsWith("-") || label.endsWith("-"))) {
    throw new Error("Site session host is invalid");
  }
  return host;
}

/** The trusted caller must verify the explicit save action and account identity.
 * Zero the returned buffer after envelope encryption. */
export function encodeHostedSiteSession(session: HostedSiteSession,
  expected: { candidateId: string; artifactId: string; siteHost: string },
  now = new Date()): Buffer {
  if (!session || typeof session !== "object" || Array.isArray(session)
    || Object.keys(session).some(key => !["version", "candidateId", "artifactId", "siteHost",
      "capturedAt", "expiresAt", "browserState", "draft"].includes(key))
    || session.version !== 1 || !UUID.test(session.candidateId) || !UUID.test(session.artifactId)
    || session.candidateId !== expected.candidateId || session.artifactId !== expected.artifactId
    || canonicalSiteHost(session.siteHost) !== canonicalSiteHost(expected.siteHost)) {
    throw new Error("Site session identity is invalid");
  }
  const capturedAt = Date.parse(session.capturedAt);
  const expiresAt = Date.parse(session.expiresAt);
  if (!Number.isFinite(capturedAt) || !Number.isFinite(expiresAt)
    || capturedAt > now.getTime() + 30_000 || now.getTime() - capturedAt > 60_000
    || expiresAt <= now.getTime() || expiresAt - capturedAt > MAX_LIFETIME_MS) {
    throw new Error("Site session lifetime is invalid");
  }
  verifyExactHostBrowserState(session.browserState, session.siteHost);
  if (session.draft !== undefined) {
    const draft = session.draft;
    if (!draft || typeof draft !== "object" || Array.isArray(draft)
      || Object.keys(draft).some(key => !["runId", "job", "formUrl", "resumeSha256",
        "formManifestHash", "textEdits", "sourceTaskArn", "sourceHandoffId"].includes(key))
      || !ECS_TASK.test(draft.sourceTaskArn) || !UUID.test(draft.sourceHandoffId)
      || new URL(draft.formUrl).hostname !== session.siteHost
      || !draft.formManifestHash || !draft.textEdits?.length || expiresAt - capturedAt > SITE_DRAFT_LIFETIME_MS) {
      throw new Error("Site session draft is invalid");
    }
    const handoff = siteSessionHandoff(session);
    if (!handoff) throw new Error("Site session draft is unavailable");
    encodeHostedHandoff(handoff).fill(0);
  }
  const bytes = Buffer.from(JSON.stringify(session), "utf8");
  if (bytes.byteLength > MAX_BYTES) {
    bytes.fill(0);
    throw new Error("Site session is oversized");
  }
  return bytes;
}

/** The caller must verify that the durable site registry still points to this
 * artifact and is not revoked, including immediately before any site action. */
export function decodeHostedSiteSession(bytes: Uint8Array,
  expected: { candidateId: string; artifactId: string; siteHost: string },
  now = new Date()): HostedSiteSession {
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_BYTES) {
    throw new Error("Site session is unavailable");
  }
  let session: HostedSiteSession;
  try { session = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as HostedSiteSession; }
  catch { throw new Error("Site session is unavailable"); }
  if (!session || typeof session !== "object" || Array.isArray(session)) {
    throw new Error("Site session is unavailable");
  }
  // Decode accepts an older capture, but reuses the full structural check.
  const captured = Date.parse(session.capturedAt);
  if (!Number.isFinite(captured) || captured > now.getTime() + 30_000
    || now.getTime() - captured > MAX_LIFETIME_MS) throw new Error("Site session expired");
  const encoded = encodeHostedSiteSession(session, expected, new Date(captured));
  encoded.fill(0);
  if (Date.parse(session.expiresAt) <= now.getTime()) throw new Error("Site session expired");
  return session;
}

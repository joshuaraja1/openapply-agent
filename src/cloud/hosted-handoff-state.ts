import { officialJobKey, type OfficialJobIdentity } from "./durable-journal.js";

const MAX_STATE_BYTES = 512_000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** Sensitive browser state belongs only in a CandidateVault handoff object. */
export interface HostedHandoffState {
  version: 1;
  candidateId: string;
  runId: string;
  job: OfficialJobIdentity;
  formUrl: string;
  resumeSha256: string;
  formManifestHash?: string;
  // Explicitly approved text edits. File uploads, credentials, and hidden
  // controls are excluded by the caller and by the restore target checks.
  textEdits?: Array<{ htmlName: string; value: string }>;
  capturedAt: string;
  blockerCodes: string[];
  browserState: { cookies: unknown[]; origins: unknown[] };
}

function officialOrigin(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port
    || parsed.hash || !parsed.hostname) throw new Error("Handoff form URL is unsafe");
  return parsed;
}

/** Restrict portable Playwright state to one exact HTTPS host. */
export function verifyExactHostBrowserState(value: HostedHandoffState["browserState"], host: string): void {
  if (!value || !Array.isArray(value.cookies) || !Array.isArray(value.origins)
    || value.cookies.length > 200 || value.origins.length > 5) {
    throw new Error("Handoff browser state is invalid");
  }
  for (const item of value.cookies) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Handoff cookie is invalid");
    const cookie = item as Record<string, unknown>;
    const allowed = new Set(["name", "value", "domain", "path", "expires", "httpOnly", "secure", "sameSite", "partitionKey"]);
    if (Object.keys(cookie).some(key => !allowed.has(key))
      || typeof cookie.path !== "string" || !cookie.path.startsWith("/")
      || typeof cookie.expires !== "number" || !Number.isFinite(cookie.expires)
      || typeof cookie.httpOnly !== "boolean" || cookie.secure !== true
      || !["Strict", "Lax", "None"].includes(String(cookie.sameSite))
      || (cookie.partitionKey !== undefined && cookie.partitionKey !== `https://${host}`)) {
      throw new Error("Handoff cookie has unsafe fields");
    }
    if (typeof cookie.domain !== "string"
      || cookie.domain !== host
      || typeof cookie.name !== "string" || typeof cookie.value !== "string") {
      throw new Error("Handoff cookie is outside the employer host");
    }
  }
  const origins = new Set<string>();
  for (const item of value.origins) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Handoff origin is invalid");
    const origin = item as Record<string, unknown>;
    if (Object.keys(origin).some(key => key !== "origin" && key !== "localStorage")) {
      throw new Error("Handoff origin has unsafe fields");
    }
    if (typeof origin.origin !== "string" || origin.origin !== `https://${host}`
      || !Array.isArray(origin.localStorage) || origin.localStorage.length > 500) {
      throw new Error("Handoff origin is outside the employer host");
    }
    if (origins.has(origin.origin)) throw new Error("Handoff origin is duplicated");
    origins.add(origin.origin);
    const names = new Set<string>();
    for (const item of origin.localStorage) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Handoff local storage entry is invalid");
      }
      const entry = item as Record<string, unknown>;
      if (Object.keys(entry).some(key => key !== "name" && key !== "value")
        || typeof entry.name !== "string" || typeof entry.value !== "string"
        || names.has(entry.name)) throw new Error("Handoff local storage entry is invalid");
      names.add(entry.name);
    }
  }
}

/** The caller must zero this buffer after encrypting it. */
export function encodeHostedHandoff(state: HostedHandoffState): Buffer {
  if (state.version !== 1 || !UUID.test(state.candidateId) || !UUID.test(state.runId)
    || !/^[a-f0-9]{64}$/.test(state.resumeSha256)
    || (state.formManifestHash !== undefined && !/^[a-f0-9]{64}$/.test(state.formManifestHash))
    || !Array.isArray(state.blockerCodes) || state.blockerCodes.length > 25
    || state.blockerCodes.some(code => !/^[a-z][a-z0-9-]{0,79}$/.test(code))
    || !Number.isFinite(Date.parse(state.capturedAt))) {
    throw new Error("Handoff metadata is invalid");
  }
  if (state.textEdits !== undefined && (!state.formManifestHash
    || !Array.isArray(state.textEdits) || state.textEdits.length > 20
    || state.textEdits.some(edit => !edit || typeof edit.htmlName !== "string"
      || !/^[a-zA-Z0-9_.\[\]-]{1,150}$/.test(edit.htmlName)
      || typeof edit.value !== "string" || edit.value.length > 4000)
    || new Set(state.textEdits.map(edit => edit.htmlName)).size !== state.textEdits.length)) {
    throw new Error("Handoff text edits are invalid");
  }
  officialJobKey(state.job);
  const url = officialOrigin(state.formUrl);
  verifyExactHostBrowserState(state.browserState, url.hostname.toLowerCase());
  const bytes = Buffer.from(JSON.stringify(state), "utf8");
  if (bytes.byteLength > MAX_STATE_BYTES) { bytes.fill(0); throw new Error("Handoff state is oversized"); }
  return bytes;
}

/** Validates exact run and job before a new task may restore the session. */
export function decodeHostedHandoff(bytes: Uint8Array, expected: {
  candidateId: string; runId: string; job: OfficialJobIdentity; employerHost: string;
}, now = new Date()): HostedHandoffState {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_STATE_BYTES) {
    throw new Error("Handoff state is unavailable");
  }
  let value: HostedHandoffState;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as HostedHandoffState; }
  catch { throw new Error("Handoff state is unavailable"); }
  // Round-trip through the encoder to apply all structure and host checks.
  const encoded = encodeHostedHandoff(value);
  encoded.fill(0);
  const captured = Date.parse(value.capturedAt);
  if (value.candidateId !== expected.candidateId || value.runId !== expected.runId
    || officialJobKey(value.job) !== officialJobKey(expected.job)
    || officialOrigin(value.formUrl).hostname.toLowerCase() !== expected.employerHost.toLowerCase()
    || captured > now.getTime() + 30_000 || now.getTime() - captured > MAX_AGE_MS) {
    throw new Error("Handoff state does not match the authorized run");
  }
  return value;
}

import { z } from "zod";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import { canonicalSiteHost } from "../cloud/hosted-site-session.js";
import type { VerifySubject } from "./checkout-http.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const site = z.strictObject({ name: z.string().trim().min(1).max(80), host: z.string() });
const connection = z.strictObject({ host: z.string(), status: z.enum(["active", "expired", "revoking"]),
  expiresAt: z.iso.datetime().optional() });
const listed = z.strictObject({ supportedSites: z.array(site).max(20),
  connections: z.array(connection).max(20) });
const handoffPath = /^\/site-connect\/([a-f0-9-]+)$/;

export interface SiteConnectionHttpPorts {
  list(candidateId: string): Promise<unknown>;
  beginConnect(candidateId: string, siteHost: string): Promise<{ handoffPath: string }>;
  consentToSave(candidateId: string, handoffId: string, siteHost: string): Promise<"consented">;
  disconnect(candidateId: string, siteHost: string): Promise<"revoked" | "pending" | "absent">;
}

function respond(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'",
  } });
}

async function boundedBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 512) throw new Error("Body too large");
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/** Authenticated account contract only. No route invokes this handler until
 * the hosted browser handoff and registry lifecycle have concrete ports. */
export async function handleSiteConnectionsHttp(request: Request, deps: {
  appOrigin: string; issuer: string; verifySubject: VerifySubject;
  ports: SiteConnectionHttpPorts;
}): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!["/api/candidates/site-connections", "/api/candidates/site-connections/connect",
    "/api/candidates/site-connections/save",
    "/api/candidates/site-connections/disconnect"].includes(path)) return respond(404, { error: "Not found" });
  const readOnly = path === "/api/candidates/site-connections";
  if (request.method !== (readOnly ? "GET" : "POST")) return respond(405, { error: "Method not allowed" });
  if (url.search || url.hash) return respond(400, { error: "Invalid request" });
  const origin = request.headers.get("origin");
  if (origin !== deps.appOrigin && !(readOnly && origin === null
    && request.headers.get("sec-fetch-site") === "same-origin")) {
    return respond(403, { error: "Origin not allowed" });
  }
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
    .exec(request.headers.get("authorization") ?? "");
  if (!match) return respond(401, { error: "Authentication required" });
  let candidateId: string;
  try { candidateId = candidateIdForSubject(deps.issuer, await deps.verifySubject(match[1]!)); }
  catch { return respond(401, { error: "Authentication required" }); }
  try {
    if (readOnly) {
      const payload = listed.parse(await deps.ports.list(candidateId));
      const supported = new Set(payload.supportedSites.map(value => canonicalSiteHost(value.host)));
      if (supported.size !== payload.supportedSites.length
        || payload.connections.some(value => !supported.has(canonicalSiteHost(value.host)))) {
        throw new Error("Invalid list");
      }
      return respond(200, payload);
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
      return respond(415, { error: "JSON required" });
    }
    const raw = await boundedBody(request);
    if (path.endsWith("/save")) {
      const input = z.strictObject({ siteHost: z.string(), handoffId: uuid,
        acknowledgement: z.literal("Save this site session") }).parse(raw);
      const state = z.literal("consented").parse(await deps.ports.consentToSave(
        candidateId, input.handoffId, canonicalSiteHost(input.siteHost)));
      return respond(202, { state });
    }
    const input = z.strictObject({ siteHost: z.string() }).parse(raw);
    const host = canonicalSiteHost(input.siteHost);
    if (path.endsWith("/disconnect")) {
      const state = z.enum(["revoked", "pending", "absent"])
        .parse(await deps.ports.disconnect(candidateId, host));
      return respond(state === "pending" ? 202 : 200, { state });
    }
    const available = listed.parse(await deps.ports.list(candidateId));
    if (!available.supportedSites.some(site => canonicalSiteHost(site.host) === host)) {
      throw new Error("Unsupported site");
    }
    const result = await deps.ports.beginConnect(candidateId, host);
    const matchPath = handoffPath.exec(result.handoffPath);
    if (!matchPath || !uuid.safeParse(matchPath[1]).success) throw new Error("Invalid handoff path");
    return respond(201, { handoffPath: result.handoffPath });
  } catch { return respond(503, { error: "Site connection unavailable" }); }
}

import { z } from "zod";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import { matchedOfficialJobs, type JobDiscoveryPorts } from "./job-discovery.js";
import type { OfficialLeadRow } from "../cloud/official-lead-sync.js";
import type { VerifySubject } from "./checkout-http.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const choice = z.strictObject({ leadId: uuid, action: z.enum(["save", "dismiss"]) });
export type SavedJob = { leadId: string; title: string; company: string;
  location: string | null; provider: string; officialUrl: string | null;
  available: boolean };
export type SavedJobsPage = { jobs: SavedJob[]; nextCursor: string | null };
export interface SavedJobsStore {
  choose(candidateId: string, subjectId: string, lead: OfficialLeadRow,
    action: "save" | "dismiss", now: Date): Promise<void>;
  list(candidateId: string, subjectId: string, cursor?: string, now?: Date): Promise<SavedJobsPage>;
  dismissExisting(candidateId: string, subjectId: string, leadId: string, now: Date): Promise<boolean>;
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'",
  } });
}

/** The browser supplies only a lead ID and choice. Identity is derived from a
 * verified sign-in token, while the current matching/official-lead rules
 * decide which lead may be changed. This endpoint never enqueues a run. */
export async function handleSavedJobsHttp(request: Request, deps: {
  appOrigin: string; issuer: string; verifySubject: VerifySubject;
  discovery: JobDiscoveryPorts; store: SavedJobsStore; now?: () => Date;
}): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/jobs/saved" && url.pathname !== "/api/jobs/choice") {
    return json(404, { error: "Not found" });
  }
  const listing = url.pathname === "/api/jobs/saved";
  if (request.method !== (listing ? "GET" : "POST")) return json(405, { error: "Method not allowed" });
  if (request.headers.get("origin") !== deps.appOrigin
    && !(listing && request.headers.get("origin") === null
      && request.headers.get("sec-fetch-site") === "same-origin")) {
    return json(403, { error: "Origin not allowed" });
  }
  if (url.hash || [...url.searchParams.keys()].some(key => key !== "cursor")
    || (!listing && url.search) || url.searchParams.getAll("cursor").length > 1) {
    return json(400, { error: "Invalid request" });
  }
  const cursor = url.searchParams.get("cursor") ?? undefined;
  if (cursor !== undefined && !uuid.safeParse(cursor).success) {
    return json(400, { error: "Invalid cursor" });
  }
  const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
    .exec(request.headers.get("authorization") ?? "");
  if (!token) return json(401, { error: "Authentication required" });
  let subjectId: string;
  try { subjectId = await deps.verifySubject(token[1]!); }
  catch { return json(401, { error: "Authentication required" }); }
  const candidateId = candidateIdForSubject(deps.issuer, subjectId);
  const now = deps.now?.() ?? new Date();
  try {
    if (listing) {
      const page = await deps.store.list(candidateId, subjectId, cursor, now);
      return json(200, z.strictObject({ jobs: z.array(z.strictObject({
        leadId: uuid, title: z.string().min(1).max(300), company: z.string().min(1).max(300),
        location: z.string().nullable(), provider: z.string().min(1).max(30),
        officialUrl: z.url().nullable(), available: z.boolean(),
      })).max(20), nextCursor: uuid.nullable() }).parse(page));
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
      return json(415, { error: "JSON required" });
    }
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength > 1024) return json(413, { error: "Request too large" });
    let parsed: z.infer<typeof choice>;
    try { parsed = choice.parse(JSON.parse(new TextDecoder().decode(bytes))); }
    catch { return json(400, { error: "Invalid choice" }); }
    if (parsed.action === "dismiss"
      && await deps.store.dismissExisting(candidateId, subjectId, parsed.leadId, now)) {
      return json(200, { leadId: parsed.leadId, state: "dismissed" });
    }
    const profile = await deps.discovery.loadReviewedProfile(candidateId, subjectId);
    if (!profile) return json(403, { error: "Reviewed profile required" });
    let leads: OfficialLeadRow[];
    let allowed = false;
    try {
      leads = await deps.discovery.loadOfficialLeads();
      for (let page = 0; page < 10 && !allowed; page++) {
        allowed = matchedOfficialJobs(leads, profile, candidateId, now, page)
          .jobs.some(job => job.leadId === parsed.leadId);
      }
    } finally { profile.fill(0); }
    const lead = leads!.find(row => row.leadId === parsed.leadId);
    if (!allowed || !lead) return json(404, { error: "Verified job unavailable" });
    await deps.store.choose(candidateId, subjectId, lead, parsed.action, now);
    return json(200, { leadId: parsed.leadId, state: parsed.action === "save" ? "saved" : "dismissed" });
  } catch {
    return json(503, { error: "Saved jobs temporarily unavailable" });
  }
}

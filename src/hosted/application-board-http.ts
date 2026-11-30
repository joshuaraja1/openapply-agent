import { z } from "zod";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import type { VerifySubject } from "./checkout-http.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const state = z.enum(["created", "pending_queue", "queued", "launched",
  "preview_complete", "needs_human", "completed", "blocked",
  "needs_reconciliation", "confirmed", "permission_unavailable"]);
const item = z.strictObject({ runId: uuid, createdAt: z.string().datetime(),
  state, title: z.string().min(1).max(300).optional(),
  company: z.string().min(1).max(300).optional(),
  officialUrl: z.url().refine(value => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  }).optional() });
export type ApplicationBoardItem = z.infer<typeof item>;
export type ApplicationBoardPage = { applications: ApplicationBoardItem[]; nextCursor: string | null };

function respond(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'",
  } });
}

/** A user can only request runs in the candidate partition derived from their
 * verified identity. The board never returns browser state, answers, or vault keys. */
export async function handleApplicationBoardHttp(request: Request, deps: {
  appOrigin: string; issuer: string; verifySubject: VerifySubject;
  list(candidateId: string, subjectId: string, cursor?: string): Promise<ApplicationBoardPage>;
}): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/applications/board") return respond(404, { error: "Not found" });
  if (request.method !== "GET") return respond(405, { error: "Method not allowed" });
  if (url.hash || [...url.searchParams.keys()].some(key => key !== "cursor")
    || url.searchParams.getAll("cursor").length > 1) return respond(400, { error: "Invalid request" });
  const cursor = url.searchParams.get("cursor") ?? undefined;
  if (cursor !== undefined && !uuid.safeParse(cursor).success) return respond(400, { error: "Invalid cursor" });
  const origin = request.headers.get("origin");
  if (origin !== deps.appOrigin && !(origin === null
    && request.headers.get("sec-fetch-site") === "same-origin")) {
    return respond(403, { error: "Origin not allowed" });
  }
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
    .exec(request.headers.get("authorization") ?? "");
  if (!match) return respond(401, { error: "Authentication required" });
  let subjectId: string;
  try { subjectId = await deps.verifySubject(match[1]!); }
  catch { return respond(401, { error: "Authentication required" }); }
  try {
    const page = await deps.list(candidateIdForSubject(deps.issuer, subjectId), subjectId, cursor);
    const output = z.strictObject({ applications: z.array(item).max(20),
      nextCursor: uuid.nullable() }).parse(page);
    return respond(200, output);
  } catch { return respond(503, { error: "Applications temporarily unavailable" }); }
}

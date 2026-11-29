import { z } from "zod";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import type { VerifySubject } from "./checkout-http.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const code = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
const item = z.strictObject({
  runId: uuid, blockerCodes: z.array(code).min(1).max(25),
  createdAt: z.string().datetime(), title: z.string().min(1).max(300),
  company: z.string().min(1).max(300), officialUrl: z.url().refine(value => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  }),
  job: z.strictObject({ provider: z.string().min(1).max(200),
    employerId: z.string().min(1).max(200), requisitionId: z.string().min(1).max(200) }),
});
export type HandoffReviewItem = z.infer<typeof item>;

function respond(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'",
  } });
}

/** Only safe review metadata. Browser cookies, form answers, and artifact
 * pointers remain in the tenant vault and are never returned to the browser. */
export async function handleApplicationHandoffsHttp(request: Request, deps: {
  appOrigin: string; issuer: string; verifySubject: VerifySubject;
  list(candidateId: string): Promise<readonly HandoffReviewItem[]>;
}): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/applications/handoffs") return respond(404, { error: "Not found" });
  if (request.method !== "GET") return respond(405, { error: "Method not allowed" });
  if (url.search || url.hash) return respond(400, { error: "Invalid request" });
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
    const rows = z.array(item).max(10).parse(await deps.list(candidateIdForSubject(deps.issuer, subjectId)));
    return respond(200, { handoffs: rows });
  } catch {
    return respond(503, { error: "Review temporarily unavailable" });
  }
}

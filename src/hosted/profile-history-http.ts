import { z } from "zod";
import type { VerifySubject } from "./checkout-http.js";
import { InvalidProfileCursorError, profileCursor } from "./profile-history-cursor.js";

const profile = z.strictObject({ versionId: z.string().regex(/^[a-f0-9]{16}$/),
  applicationProfileReady: z.boolean(), verifiedAtEpoch: z.number().int().nonnegative().nullable() });
export type ProfileHistoryPage = { profiles: z.infer<typeof profile>[]; nextCursor: string | null };

function respond(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'",
  } });
}

/** Lists only safe marker metadata for the identity's own candidate partition.
 * PDF bytes, filenames, answers, and private vault keys never cross this API. */
export async function handleProfileHistoryHttp(request: Request, deps: {
  appOrigin: string; verifySubject: VerifySubject;
  candidateIdForSubject(subjectId: string): string;
  list(candidateId: string, subjectId: string, cursor?: string): Promise<ProfileHistoryPage>;
}): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/candidates/profiles") return respond(404, { error: "Not found" });
  if (request.method !== "GET") return respond(405, { error: "Method not allowed" });
  if (url.hash || [...url.searchParams.keys()].some(key => key !== "cursor")
    || url.searchParams.getAll("cursor").length > 1) return respond(400, { error: "Invalid request" });
  const cursor = url.searchParams.get("cursor") ?? undefined;
  if (cursor !== undefined && !profileCursor.safeParse(cursor).success) return respond(400, { error: "Invalid cursor" });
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
    const page = await deps.list(deps.candidateIdForSubject(subjectId), subjectId, cursor);
    const output = z.strictObject({ profiles: z.array(profile).max(20),
      nextCursor: profileCursor.nullable() }).parse(page);
    return respond(200, output);
  } catch (error) { return error instanceof InvalidProfileCursorError
    ? respond(400, { error: "Invalid cursor" })
    : respond(503, { error: "Profiles temporarily unavailable" }); }
}

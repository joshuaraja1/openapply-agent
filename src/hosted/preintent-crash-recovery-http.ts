import { ZodError } from "zod";
import { createPreIntentCrashRecovery } from "../cloud/preintent-crash-recovery.js";
import { RunConflictError, RunInputsUnavailableError } from "../cloud/hosted-run-creator.js";
import type { VerifySubject } from "./checkout-http.js";

type RecoveryPorts = Parameters<typeof createPreIntentCrashRecovery>[3];

function response(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'",
  } });
}

/** A signed-in job seeker can request a fresh, fenced run only after the old
 * browser and owner tasks have stopped and the exact job has no Submit intent.
 * The DynamoDB transaction performs those checks again at commit time. */
export async function handlePreIntentCrashRecoveryHttp(request: Request, deps: {
  appOrigin: string; issuer: string; verifySubject: VerifySubject; ports: RecoveryPorts;
  now?: Date;
}): Promise<Response> {
  if (new URL(request.url).pathname !== "/api/applications/preintent-recovery") {
    return response(404, { error: "Not found" });
  }
  if (request.method !== "POST") return response(405, { error: "Method not allowed" });
  if (request.headers.get("origin") !== deps.appOrigin) {
    return response(403, { error: "Origin not allowed" });
  }
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
    request.headers.get("authorization") ?? "");
  if (!match) return response(401, { error: "Authentication required" });
  let subjectId: string;
  try { subjectId = await deps.verifySubject(match[1]!); }
  catch { return response(401, { error: "Authentication required" }); }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return response(415, { error: "JSON request required" });
  }
  if (Number(request.headers.get("content-length")) > 2048) {
    return response(413, { error: "Request too large" });
  }
  let input: unknown;
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > 2048) return response(413, { error: "Request too large" });
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { return response(400, { error: "Invalid request" }); }
  try {
    const result = await createPreIntentCrashRecovery(deps.issuer, subjectId,
      input, deps.ports, deps.now);
    return response(result.created ? 201 : 200, { runId: result.record.runId,
      candidateId: result.record.candidateId, consentVersion: 1 });
  } catch (error) {
    if (error instanceof ZodError) return response(400, { error: "Invalid request" });
    if (error instanceof RunConflictError) return response(409, { error: "Run ID already used" });
    if (error instanceof RunInputsUnavailableError || (error instanceof Error &&
      (error.message === "Pre-intent recovery unavailable"
        || error.message === "Official job changed"
        || error.message === "Hosted access unavailable"))) {
      return response(403, { error: "Pre-intent recovery unavailable" });
    }
    return response(503, { error: "Pre-intent recovery temporarily unavailable" });
  }
}

import { ZodError } from "zod";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import { approveExactQuestion, revokeExactQuestion, QuestionApprovalConflictError,
  type QuestionApprovalPorts } from "./question-approval.js";
import type { VerifySubject } from "./checkout-http.js";

function response(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: {
    "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'",
  } });
}

async function boundedJson(request: Request): Promise<{ value?: unknown; tooLarge: boolean }> {
  if (!request.body) throw new Error("Missing request body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let count = 0; count < 129; count++) {
      const { done, value } = await reader.read();
      if (done) {
        const bytes = Buffer.concat(chunks, size);
        try {
          return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
            tooLarge: false };
        } finally { bytes.fill(0); }
      }
      size += value.byteLength;
      if (size > 4096 || count === 128) {
        void reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(value);
    }
    return { tooLarge: true };
  } finally {
    for (const chunk of chunks) chunk.fill(0);
    reader.releaseLock();
  }
}

/** Signed-in, exact-run answer approval contract. Deployment must supply a
 * trusted browser-owner prompt reader and encrypted create/revoke store. */
export async function handleQuestionApprovalHttp(request: Request, deps: {
  appOrigin: string; issuer: string; verifySubject: VerifySubject;
  ports: QuestionApprovalPorts; nowEpoch?: number;
}): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== "/api/applications/question-approvals") {
    return response(404, { error: "Not found" });
  }
  if (request.method !== "POST" && request.method !== "DELETE") {
    return response(405, { error: "Method not allowed" });
  }
  if (url.search || url.hash) return response(400, { error: "Invalid request" });
  if (request.headers.get("origin") !== deps.appOrigin) {
    return response(403, { error: "Origin not allowed" });
  }
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
    .exec(request.headers.get("authorization") ?? "");
  if (!match) return response(401, { error: "Authentication required" });
  let subjectId: string;
  try { subjectId = await deps.verifySubject(match[1]!); }
  catch { return response(401, { error: "Authentication required" }); }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
    return response(415, { error: "JSON request required" });
  }
  if (Number(request.headers.get("content-length")) > 4096) {
    return response(413, { error: "Request too large" });
  }
  let input: unknown;
  try {
    const parsed = await boundedJson(request);
    if (parsed.tooLarge) return response(413, { error: "Request too large" });
    input = parsed.value;
  } catch { return response(400, { error: "Invalid request" }); }
  const candidateId = candidateIdForSubject(deps.issuer, subjectId);
  try {
    if (request.method === "DELETE") {
      const revoked = await revokeExactQuestion(candidateId, input, deps.ports);
      return response(revoked ? 200 : 404, { revoked });
    }
    const result = await approveExactQuestion(candidateId, subjectId, input,
      deps.ports, deps.nowEpoch);
    return response(result.created ? 201 : 200, {
      runId: result.record.runId, promptId: result.record.promptId,
      version: result.record.version, useScope: result.record.useScope,
    });
  } catch (error) {
    if (error instanceof ZodError) return response(400, { error: "Invalid request" });
    if (error instanceof QuestionApprovalConflictError) {
      return response(409, { error: "Question approval already differs" });
    }
    if (error instanceof Error && error.message === "Exact question approval unavailable") {
      return response(403, { error: "Question approval unavailable" });
    }
    return response(503, { error: "Question approval temporarily unavailable" });
  }
}

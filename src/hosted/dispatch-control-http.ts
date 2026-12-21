import { z } from "zod";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import type { VerifySubject } from "./checkout-http.js";

const command = z.union([
  z.strictObject({ action: z.literal("status"), runId: z.uuid().optional() }),
  z.strictObject({ action: z.enum(["pause", "resume"]), revision: z.uuid().nullable(), runId: z.uuid().optional() }),
]);

export async function handleDispatchControl(request: Request, deps: {
  appOrigin: string;
  issuer: string;
  verifySubject: VerifySubject;
  apply(candidateId: string, input: z.infer<typeof command>): Promise<
    | { paused: boolean; revision: string | null }
    | undefined>;
}): Promise<Response> {
  const reply = (status: number, body: object) =>
    Response.json(body, { status, headers: { "cache-control": "no-store" } });
  if (request.method !== "POST") return reply(405, {});
  if (request.headers.get("origin") !== deps.appOrigin) return reply(403, {});
  if (new URL(request.url).search || !/^application\/json(?:\s*;|$)/i.test(
    request.headers.get("content-type") ?? "")) return reply(400, {});
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(request.headers.get("authorization") ?? "");
  if (!token) return reply(401, {});
  let subject: string;
  try { subject = await deps.verifySubject(token[1]!); }
  catch { return reply(401, {}); }
  const reader = request.body?.getReader();
  if (!reader) return reply(400, {});
  let input: z.infer<typeof command>;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let body = "";
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512) return reply(413, {});
      body += decoder.decode(value, { stream: true });
    }
    input = command.parse(JSON.parse(body + decoder.decode()));
  } catch { return reply(400, {}); }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  try {
    const result = await deps.apply(candidateIdForSubject(deps.issuer, subject), input);
    return result ? reply(200, result) : reply(409, { error: "Dispatch control changed. Refresh its status." });
  } catch { return reply(503, {}); }
}

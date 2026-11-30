import { z } from "zod";
import type { SiteConnectIntent } from "../cloud/aws-site-connect-intent.js";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import type { VerifySubject } from "./checkout-http.js";

const handoffPath = /^\/api\/site-browser\/([a-f0-9-]+)(\/save)?$/;
const handoffId = z.uuid().refine(value => value === value.toLowerCase());
const maxCommandBytes = 8192;
const maxScreenBytes = 1024 * 1024;
const coordinate = z.number().int().min(0).max(4095);
export const siteBrowserInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("click"), x: coordinate, y: coordinate }),
  z.strictObject({ kind: z.literal("scroll"), x: coordinate, y: coordinate,
    deltaY: z.number().int().min(-1200).max(1200) }),
  z.strictObject({ kind: z.literal("text"), text: z.string().min(1).max(1024)
    .refine(value => !/[\u0000-\u001f\u007f]/u.test(value)) }),
  z.strictObject({ kind: z.literal("key"), key: z.enum(["Backspace", "Delete", "Enter",
    "Tab", "Shift+Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) }),
]);
export type SiteBrowserInput = z.infer<typeof siteBrowserInput>;

export type SiteBrowserRelayScope = { candidateId: string; handoffId: string; ownerTaskArn: string; siteHost: string };
interface SiteBrowserRelayPorts {
  /** Must strongly read the intent and reject deactivated/deleted accounts. */
  readOwner(candidateId: string, handoffId: string): Promise<SiteConnectIntent | null>;
  /** Deliver to the exact private task, which must also authorize the command. */
  screen(scope: SiteBrowserRelayScope): Promise<Uint8Array>;
  input(scope: SiteBrowserRelayScope, command: SiteBrowserInput): Promise<void>;
  sandbox?(candidateId: string, launch: boolean):
    Promise<"available" | "unavailable" | "stopping" | { handoffId: string; restored: boolean }>;
  saveFixture?(candidateId: string, handoffId: string):
    Promise<{ state: "stopping" } | { state: "restarting"; handoffId: string }>;
  saveHosted?: NonNullable<SiteBrowserRelayPorts["saveFixture"]>;
}

const responseHeaders = {
  "cache-control": "no-store, private",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function empty(status: number): Response {
  return new Response(null, { status, headers: responseHeaders });
}

async function readInput(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing browser input");
  const bytes = new Uint8Array(maxCommandBytes);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) throw new Error("Browser input too large");
      bytes.set(value, length);
      length += value.length;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    bytes.fill(0);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Authenticated browser presentation and input only. The relay never takes
 * a target URL, browser context, capture payload, or task ARN from a client. */
export async function handleSiteBrowserRelayHttp(request: Request, deps: {
  appOrigin: string; issuer: string; verifySubject: VerifySubject;
  ports: SiteBrowserRelayPorts; nowEpoch?: () => number;
}): Promise<Response> {
  const url = new URL(request.url);
  const sandbox = url.pathname === "/api/site-browser-sandbox";
  const route = handoffPath.exec(url.pathname);
  const id = handoffId.safeParse(route?.[1]);
  const saving = route?.[2] === "/save";
  if ((!id.success && !sandbox) || (sandbox && !deps.ports.sandbox) || url.search || url.hash) return empty(404);
  const exactHandoffId = id.data ?? "";
  const readOnly = request.method === "GET";
  if (saving && !deps.ports.saveFixture && !deps.ports.saveHosted) return empty(404);
  if (saving && request.method !== "POST") return empty(405);
  if (!readOnly && request.method !== "POST") return empty(405);
  const origin = request.headers.get("origin");
  if (origin !== deps.appOrigin && !(readOnly && origin === null
    && request.headers.get("sec-fetch-site") === "same-origin")) return empty(403);
  const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
    .exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token || token.length > 8192) return empty(401);
  let candidateId: string;
  try { candidateId = candidateIdForSubject(deps.issuer, await deps.verifySubject(token)); }
  catch { return empty(401); }
  if (sandbox) {
    if (!readOnly) {
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return empty(415);
      try { z.strictObject({}).parse(await readInput(request)); }
      catch { return empty(400); }
    }
    try {
      const result = await deps.ports.sandbox!(candidateId, !readOnly);
      if (result === "unavailable") return empty(404);
      if (result === "available") return empty(204);
      return Response.json(result === "stopping" ? { state: "stopping" } : result,
        { status: 202, headers: responseHeaders });
    } catch { return empty(503); }
  }
  const currentEpoch = deps.nowEpoch ?? (() => Math.floor(Date.now() / 1000));
  async function activeOwner() {
    const intent = await deps.ports.readOwner(candidateId, exactHandoffId);
    if (!intent || intent.candidateId !== candidateId || intent.handoffId !== exactHandoffId
      || intent.state !== "pending" || !intent.ownerTaskArn || intent.expiresAtEpoch <= currentEpoch()) {
      return undefined;
    }
    return { candidateId, handoffId: intent.handoffId, siteHost: intent.siteHost, ownerTaskArn: intent.ownerTaskArn };
  }
  let command: SiteBrowserInput | undefined;
  if (!readOnly) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return empty(415);
    let input: unknown;
    try { input = await readInput(request); }
    catch { return empty(400); }
    if (saving) {
      const choice = z.strictObject({ acknowledgement: z.enum(["Save fictional draft", "Save hosted draft and restart"]) })
        .safeParse(input);
      if (!choice.success) return empty(400);
      const save = choice.data.acknowledgement === "Save fictional draft" ? deps.ports.saveFixture : deps.ports.saveHosted;
      if (!save) return empty(404);
      try {
        const result = await save(candidateId, exactHandoffId);
        return Response.json(result, { status: 202, headers: responseHeaders });
      } catch { return empty(503); }
    }
    const parsed = siteBrowserInput.safeParse(input);
    if (!parsed.success) return empty(400);
    command = parsed.data;
  }
  try {
    const scope = await activeOwner();
    if (!scope) return empty(404);
    if (command) {
      await deps.ports.input(scope, command);
      return empty(204);
    }
    const image = await deps.ports.screen(scope);
    const latest = await activeOwner();
    if (!latest || latest.ownerTaskArn !== scope.ownerTaskArn || latest.siteHost !== scope.siteHost) return empty(404);
    if (image.byteLength < 3 || image.byteLength > maxScreenBytes
      || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) return empty(502);
    return new Response(Uint8Array.from(image), { headers: { ...responseHeaders, "content-type": "image/jpeg" } });
  } catch {
    return empty(503);
  }
}

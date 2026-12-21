import { resolve4 } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import type { EmployerPostResponse } from "./trusted-employer-post.js";

const MAX_FORM_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024;
const SEND_TIMEOUT_MS = 15_000;
const DNS_TIMEOUT_MS = 3_000;

/** A duplicate or oversized media type cannot authorize a receipt. */
export function boundedResponseContentType(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && value.length <= 160 && !/[\r\n\0]/.test(value)
    ? value : undefined;
}

export interface TrustedTransport {
  resolve4(hostname: string): Promise<string[]>;
  /** Must send to the pinned IP while preserving the URL hostname for TLS and Host. */
  postPinned(destination: URL, address: string, body: Buffer,
    headers: Record<string, string>, timeoutMs: number): Promise<EmployerPostResponse>;
}

/** Fail closed on non-global, reserved, or malformed IPv4 answers. The
 * transport uses only A records so it never silently falls back to IPv6. */
export function isPublicIPv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part)
    || Number(part) > 255 || (part.length > 1 && part.startsWith("0")))) return false;
  const [a, b, c] = parts.map(Number);
  if (a === undefined || b === undefined || c === undefined) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113)) return false;
  return true;
}

function exactDestination(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || !["boards.greenhouse.io", "job-boards.greenhouse.io"]
    .includes(url.hostname.toLowerCase()) || url.username || url.password || url.port
    || url.search || url.hash
    || !/^\/[a-zA-Z0-9_-]{1,80}\/jobs\/\d{1,20}\/apply$/.test(url.pathname)) {
    throw new Error("Trusted Greenhouse destination is unavailable");
  }
  return url;
}

export async function resolvePinnedGreenhouseIPv4(hostname: string,
  resolver: TrustedTransport["resolve4"] = resolve4): Promise<string> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      resolver(hostname),
      new Promise<never>((_, reject) => { deadline = setTimeout(() =>
        reject(new Error("Trusted Greenhouse DNS deadline exceeded")), DNS_TIMEOUT_MS); }),
    ]);
    if (!addresses.length || addresses.length > 16 || addresses.some(address => !isPublicIPv4(address))) {
      throw new Error("Trusted Greenhouse DNS answer is unavailable");
    }
    return addresses[0]!;
  } finally { if (deadline) clearTimeout(deadline); }
}

export function pinnedHttpsOptions(destination: URL, address: string,
  headers: Record<string, string>, timeoutMs: number): RequestOptions {
  if (!isPublicIPv4(address) || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1 || timeoutMs > SEND_TIMEOUT_MS) {
    throw new Error("Trusted Greenhouse transport options are unavailable");
  }
  return { method: "POST", headers, agent: false, family: 4,
    servername: destination.hostname, rejectUnauthorized: true,
    maxHeaderSize: 16 * 1024,
    signal: AbortSignal.timeout(timeoutMs),
    lookup: (_hostname, _options, callback) => callback(null, address, 4) };
}

async function postPinned(destination: URL, address: string, body: Buffer,
  headers: Record<string, string>, timeoutMs: number): Promise<EmployerPostResponse> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let overflowed = false;
    let settled = false;
    const finish = (error?: Error, result?: EmployerPostResponse) => {
      if (settled) return;
      settled = true;
      for (const chunk of chunks) chunk.fill(0);
      if (error) reject(error);
      else if (result) resolve(result);
      else reject(new Error("Trusted Greenhouse response is unavailable"));
    };
    const outbound = request(destination, pinnedHttpsOptions(destination, address,
      headers, timeoutMs), response => {
      response.on("data", (part: Buffer) => {
        total += part.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          overflowed = true;
          part.fill(0);
          outbound.destroy(new Error("Employer response exceeds capture limit"));
          return;
        }
        chunks.push(part);
      });
      response.once("error", error => finish(error));
      response.once("aborted", () => finish(new Error("Employer response was interrupted")));
      response.once("end", () => {
        if (overflowed) {
          finish(new Error("Employer response exceeds capture limit"));
          return;
        }
        const captured = Buffer.concat(chunks, total);
        const contentType = boundedResponseContentType(response.headers["content-type"]);
        finish(undefined, { status: response.statusCode ?? 0,
          url: destination.href, body: captured,
          ...(contentType ? { contentType } : {}) });
      });
    });
    outbound.once("error", error => finish(error));
    outbound.end(body);
  });
}

const defaultTransport: TrustedTransport = { resolve4, postPinned };

/** One TLS POST with a pinned public IPv4 address, hostname verification,
 * no redirect handling, no retries, and strict request/response bounds.
 * The injected transport is for synthetic tests; no live sender is wired. */
export async function sendGreenhousePostOnce(url: string, body: Uint8Array,
  contentType: string, cookie?: string,
  transport: TrustedTransport = defaultTransport): Promise<EmployerPostResponse> {
  const destination = exactDestination(url);
  if (!/^(?:multipart\/form-data; boundary=[a-zA-Z0-9'()+_,.\/:=?-]{1,70}|application\/x-www-form-urlencoded)$/i
    .test(contentType) || contentType.length > 160 || body.byteLength < 1
    || body.byteLength > MAX_FORM_BYTES
    || (cookie && (Buffer.byteLength(cookie) > 8 * 1024 || /[\r\n\0]/.test(cookie)))) {
    throw new Error("Trusted Greenhouse request headers are unavailable");
  }
  const headers: Record<string, string> = {
    "content-type": contentType, accept: "text/html, text/plain",
    "content-length": String(body.byteLength),
    ...(cookie ? { cookie } : {}),
  };
  // Snapshot mutable browser-supplied bytes before the first await.
  const outbound = Buffer.from(body);
  try {
    const address = await resolvePinnedGreenhouseIPv4(destination.hostname, transport.resolve4);
    const response = await transport.postPinned(destination, address, outbound,
      headers, SEND_TIMEOUT_MS);
    if (response.url !== destination.href || !Number.isInteger(response.status)
      || response.status < 100 || response.status > 599
      || response.body.byteLength > MAX_RESPONSE_BYTES) {
      response.body.fill(0);
      throw new Error("Trusted Greenhouse response is unavailable");
    }
    return response;
  } finally { outbound.fill(0); }
}

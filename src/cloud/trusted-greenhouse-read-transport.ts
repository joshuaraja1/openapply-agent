import { resolve4 } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { isPublicIPv4 } from "./trusted-greenhouse-transport.js";

const DNS_TIMEOUT_MS = 3_000;
const READ_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 512 * 1024;

export interface TrustedReadResponse {
  status: number;
  url: string;
  headers: Pick<Headers, "get">;
  body: ReadableStream<Uint8Array<ArrayBufferLike>> | null;
}
export interface PinnedReadTransport {
  resolve4(hostname: string): Promise<string[]>;
  getPinned(destination: URL, address: string, method: "GET" | "HEAD",
    signal: AbortSignal): Promise<TrustedReadResponse>;
}

function exactReadDestination(raw: string): URL {
  const destination = new URL(raw);
  const posting = ["boards.greenhouse.io", "job-boards.greenhouse.io"]
    .includes(destination.hostname) && !destination.search
    && /^\/[A-Za-z0-9_-]{1,80}\/jobs\/\d{1,20}$/.test(destination.pathname);
  const embedBoard = destination.searchParams.get("for");
  const embedToken = destination.searchParams.get("token");
  const embed = destination.hostname === "job-boards.greenhouse.io"
    && destination.pathname === "/embed/job_app"
    && embedBoard !== null && /^[A-Za-z0-9_-]{1,80}$/.test(embedBoard)
    && embedToken !== null && /^\d{1,20}$/.test(embedToken)
    && destination.search === `?for=${encodeURIComponent(embedBoard)}&token=${embedToken}`;
  if (destination.protocol !== "https:"
    || destination.username || destination.password || destination.port
    || destination.hash || (!posting && !embed)) {
    throw new Error("Trusted Greenhouse read destination is unavailable");
  }
  return destination;
}

export function pinnedReadOptions(destination: URL, address: string,
  method: "GET" | "HEAD", signal: AbortSignal): RequestOptions {
  if (!isPublicIPv4(address) || (method !== "GET" && method !== "HEAD")) {
    throw new Error("Trusted Greenhouse read options are unavailable");
  }
  return { method, agent: false, family: 4, servername: destination.hostname,
    rejectUnauthorized: true, maxHeaderSize: 16 * 1024, signal,
    headers: { accept: "text/html", "accept-encoding": "identity" },
    lookup: (_hostname, _options, callback) => callback(null, address, 4) };
}

async function getPinned(destination: URL, address: string,
  method: "GET" | "HEAD", signal: AbortSignal): Promise<TrustedReadResponse> {
  return new Promise((resolve, reject) => {
    const outbound = request(destination, pinnedReadOptions(destination, address,
      method, signal), response => {
      const mediaType = response.headers["content-type"];
      const length = response.headers["content-length"];
      const declaredLength = typeof length === "string" ? Number(length) : NaN;
      if (typeof mediaType !== "string" || mediaType.length > 160
        || !/^text\/html(?:\s*;|$)/i.test(mediaType)
        || typeof length === "string" && (!Number.isSafeInteger(declaredLength)
          || declaredLength < 0 || declaredLength > MAX_RESPONSE_BYTES)) {
        response.destroy();
        reject(new Error("Trusted Greenhouse read response is unavailable"));
        return;
      }
      resolve({ status: response.statusCode ?? 0, url: destination.href,
        headers: new Headers({ "content-type": mediaType }),
        body: Readable.toWeb(response) as ReadableStream<Uint8Array<ArrayBufferLike>> });
    });
    outbound.once("error", reject);
    outbound.end();
  });
}

const defaultTransport: PinnedReadTransport = { resolve4, getPinned };

/** One trusted, no-cookie GET/HEAD with public IPv4 pinning and hostname TLS.
 * Redirects are returned to the caller for rejection, never followed. */
export async function fetchPinnedGreenhousePostingOnce(rawUrl: string, init: RequestInit,
  transport: PinnedReadTransport = defaultTransport): Promise<TrustedReadResponse> {
  const destination = exactReadDestination(rawUrl);
  if ((init.method !== "GET" && init.method !== "HEAD") || init.redirect !== "manual"
    || init.body !== undefined && init.body !== null
    || init.credentials && init.credentials !== "omit"
    || new Headers(init.headers).get("accept") !== "text/html"
    || new Headers(init.headers).has("cookie")
    || [...new Headers(init.headers).keys()].some(key => key !== "accept")) {
    throw new Error("Trusted Greenhouse read request is unavailable");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([
    transport.resolve4(destination.hostname),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(
      new Error("Trusted Greenhouse read DNS deadline exceeded")), DNS_TIMEOUT_MS); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  if (!addresses.length || addresses.length > 16 || addresses.some(ip => !isPublicIPv4(ip))) {
    throw new Error("Trusted Greenhouse read DNS answer is unavailable");
  }
  const signal = init.signal ?? AbortSignal.timeout(READ_TIMEOUT_MS);
  return transport.getPinned(destination, addresses[0]!, init.method, signal);
}

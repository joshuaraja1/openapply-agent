import type { EmployerPostResponse } from "./trusted-employer-post.js";

const MAX_RESPONSE_BYTES = 32 * 1024;
const SEND_TIMEOUT_MS = 15_000;

export type TrustedFetch = (url: string, init: RequestInit) => Promise<Response>;

/** One bounded upstream request. Only a trusted capture identity may call this,
 * after durable authorization and the one-send claim. The caller owns URL and
 * form validation; this transport never retries or follows a redirect. */
export async function sendGreenhousePostOnce(url: string, body: Uint8Array,
  contentType: string, cookie?: string, fetchOnce: TrustedFetch = fetch): Promise<EmployerPostResponse> {
  const destination = new URL(url);
  if (destination.protocol !== "https:"
    || !["boards.greenhouse.io", "job-boards.greenhouse.io"].includes(destination.hostname.toLowerCase())
    || destination.username || destination.password || destination.port || destination.hash) {
    throw new Error("Trusted Greenhouse destination is unavailable");
  }
  if (!/^(?:multipart\/form-data; boundary=[a-zA-Z0-9'()+_,.\/:=?-]{1,70}|application\/x-www-form-urlencoded)$/i
    .test(contentType) || contentType.length > 160 || body.byteLength < 1
    || body.byteLength > 2 * 1024 * 1024
    || (cookie && (Buffer.byteLength(cookie) > 8 * 1024 || /[\r\n\0]/.test(cookie)))) {
    throw new Error("Trusted Greenhouse request headers are unavailable");
  }

  const headers = new Headers({ "content-type": contentType, accept: "text/html, text/plain" });
  if (cookie) headers.set("cookie", cookie);
  const outbound = Buffer.from(body);
  try {
    const response = await fetchOnce(destination.href, {
      method: "POST", body: outbound, headers, redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      if (reader) {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > MAX_RESPONSE_BYTES) throw new Error("Employer response exceeds capture limit");
          chunks.push(part.value);
        }
      }
      return { status: response.status, url: response.url,
        body: Buffer.concat(chunks, total) };
    } finally {
      await reader?.cancel().catch(() => {});
    }
  } finally {
    outbound.fill(0);
  }
}

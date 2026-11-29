import type { Route } from "playwright";
import type { InterceptedEmployerPost } from "../cloud/trusted-employer-post.js";

export type BrowserPostHandoff = (post: InterceptedEmployerPost) =>
  Promise<"captured" | "needs_reconciliation">;

/** Browser-side half of the reviewed Greenhouse handoff. The route is aborted
 * before the private sender sees any bytes, so Chromium never makes the final
 * employer POST. This is intentionally not registered by the cloud task CLI. */
export function createTrustedGreenhouseSubmitBridge(binding: {
  candidateId: string; runId: string; leaseToken: string; postUrl: string;
}, handoff: BrowserPostHandoff): {
  capture(route: Route): Promise<"captured" | "needs_reconciliation">;
} {
  const expected = Object.freeze({ ...binding });
  let attempted = false;
  return { async capture(route) {
    // Set the latch before any await. A page can dispatch concurrent submits.
    if (attempted) {
      await route.abort("blockedbyclient");
      return "needs_reconciliation";
    }
    attempted = true;
    const request = route.request();
    let headers: Record<string, string>;
    let bytes: Buffer | null;
    try {
      bytes = request.postDataBuffer();
      headers = await request.allHeaders();
    } catch (error) {
      await route.abort("blockedbyclient");
      throw error;
    }
    const contentType = headers["content-type"] ?? "";
    const cookie = headers.cookie;
    if (request.method() !== "POST" || request.url() !== expected.postUrl
      || !bytes || bytes.byteLength < 1 || bytes.byteLength > 2 * 1024 * 1024
      || !/^(?:multipart\/form-data; boundary=[a-zA-Z0-9'()+_,.\/:=?-]{1,70}|application\/x-www-form-urlencoded)$/i
        .test(contentType)
      || contentType.length > 160 || (cookie && (Buffer.byteLength(cookie) > 8 * 1024
        || /[\r\n\0]/.test(cookie)))) {
      await route.abort("blockedbyclient");
      throw new Error("Browser final request does not match the reviewed Greenhouse route");
    }
    const body = Buffer.from(bytes);
    try {
      // If route interception cannot block the browser request, do not ask the
      // trusted service to send a second request.
      await route.abort("blockedbyclient");
      return await handoff({ candidateId: expected.candidateId, runId: expected.runId,
        leaseToken: expected.leaseToken, url: expected.postUrl, contentType,
        ...(cookie === undefined ? {} : { cookie }), body });
    } finally { body.fill(0); }
  } };
}

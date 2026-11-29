import { describe, expect, it, vi } from "vitest";
import { sendGreenhousePostOnce, type TrustedFetch }
  from "../src/cloud/trusted-greenhouse-transport.js";

const url = "https://boards.greenhouse.io/acme/jobs/123456/apply";
const body = () => new TextEncoder().encode("first_name=Taylor");

describe("trusted Greenhouse one-shot transport", () => {
  it("uses one bounded POST, manual redirects, and a timeout signal", async () => {
    let outbound: Uint8Array | undefined;
    const fetchOnce: TrustedFetch = vi.fn(async (input, init) => {
      expect(input).toBe(url);
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("manual");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect((init.headers as Headers).get("content-type"))
        .toBe("application/x-www-form-urlencoded");
      expect((init.headers as Headers).get("cookie")).toBe("session=example");
      outbound = init.body as Uint8Array;
      expect(new TextDecoder().decode(outbound)).toBe("first_name=Taylor");
      return new Response("Application received", { status: 200 });
    });
    const result = await sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", "session=example", fetchOnce);
    expect(result.status).toBe(200);
    expect(result.url).toBe(""); // Mock Response has no upstream URL.
    expect(new TextDecoder().decode(result.body)).toBe("Application received");
    expect(fetchOnce).toHaveBeenCalledTimes(1);
    expect(outbound?.every(byte => byte === 0)).toBe(true);
  });

  it("never follows a redirect or retries an ambiguous failure", async () => {
    const redirected: TrustedFetch = vi.fn(async () =>
      new Response("Moved", { status: 302, headers: { location: "https://evil.test/" } }));
    const result = await sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", undefined, redirected);
    expect(result.status).toBe(302);
    expect(redirected).toHaveBeenCalledOnce();
    expect((redirected as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.redirect).toBe("manual");

    const timedOut: TrustedFetch = vi.fn(async () => { throw new Error("timeout"); });
    await expect(sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", undefined, timedOut)).rejects.toThrow("timeout");
    expect(timedOut).toHaveBeenCalledOnce();
  });

  it("rejects an oversized response without issuing another request", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(32 * 1024 + 1)); },
      cancel() { cancelled = true; },
    });
    const fetchOnce: TrustedFetch = vi.fn(async () => new Response(stream));
    await expect(sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", undefined, fetchOnce))
      .rejects.toThrow("exceeds capture limit");
    expect(cancelled).toBe(true);
    expect(fetchOnce).toHaveBeenCalledOnce();
  });

  it.each([
    "http://boards.greenhouse.io/acme/jobs/123456/apply",
    "https://boards.greenhouse.io.evil.test/acme/jobs/123456/apply",
    "https://user@boards.greenhouse.io/acme/jobs/123456/apply",
    "https://boards.greenhouse.io:444/acme/jobs/123456/apply",
  ])("rejects untrusted destination %s before sending", async destination => {
    const fetchOnce: TrustedFetch = vi.fn();
    await expect(sendGreenhousePostOnce(destination, body(),
      "application/x-www-form-urlencoded", undefined, fetchOnce)).rejects.toThrow();
    expect(fetchOnce).not.toHaveBeenCalled();
  });

  it("rejects oversized requests and injected cookie headers before sending", async () => {
    const fetchOnce: TrustedFetch = vi.fn();
    await expect(sendGreenhousePostOnce(url, new Uint8Array(2 * 1024 * 1024 + 1),
      "application/x-www-form-urlencoded", undefined, fetchOnce)).rejects.toThrow();
    await expect(sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", "a=b\r\nother: value", fetchOnce)).rejects.toThrow();
    expect(fetchOnce).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import { readPrivateGreenhousePosting } from "../src/cloud/signed-private-greenhouse-read-client.js";

const scope = {
  candidateId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  leaseToken: "33333333-3333-4333-8333-333333333333",
};
const config = {
  privateBaseUrl: "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging",
  region: "us-east-1", endpointId: "vpce-a1b2c3",
};
const credentials = async () => ({ accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "test-secret", sessionToken: "test-session" });

function reply(target: URL, text: string, options: { status?: number;
  headers?: Record<string, string>; url?: string } = {}): Response {
  const response = new Response(text, { status: options.status ?? 200,
    headers: { "content-type": "text/html; charset=utf-8", ...options.headers } });
  Object.defineProperty(response, "url", { value: options.url ?? target.href });
  return response;
}

describe("signed private Greenhouse read client", () => {
  it("signs only the bound private API route and returns bounded HTML", async () => {
    const fetcher = vi.fn(async (target: URL, init: RequestInit) => {
      expect(target.href).toBe(`${config.privateBaseUrl}/greenhouse/${scope.candidateId}/${scope.runId}`);
      expect(init.method).toBe("GET");
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toContain("Credential=AKIDEXAMPLE/");
      expect(headers.authorization).toContain("/us-east-1/execute-api/aws4_request");
      expect(headers["x-amz-security-token"]).toBe("test-session");
      expect(headers["x-openapply-lease-token"]).toBe(scope.leaseToken);
      expect(headers.authorization).toContain("x-openapply-lease-token");
      expect(headers.cookie).toBeUndefined();
      return reply(target, "<title>Job</title>");
    });
    await expect(readPrivateGreenhousePosting(config, scope, "GET", {
      credentials, fetcher: fetcher as unknown as typeof fetch,
    })).resolves.toEqual(Buffer.from("<title>Job</title>"));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("signs the embed selector as part of the exact private request", async () => {
    const fetcher = vi.fn(async (target: URL, init: RequestInit) => {
      expect(target.searchParams.get("resource")).toBe("embed");
      expect(target.searchParams.has("leaseToken")).toBe(false);
      const headers = init.headers as Record<string, string>;
      expect(headers.authorization).toContain("SignedHeaders=");
      expect(headers["x-openapply-lease-token"]).toBe(scope.leaseToken);
      expect(headers.cookie).toBeUndefined();
      return reply(target, "<form></form>");
    });
    await expect(readPrivateGreenhousePosting(config, scope, "GET", {
      credentials, fetcher: fetcher as unknown as typeof fetch,
    }, "embed")).resolves.toEqual(Buffer.from("<form></form>"));
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("rejects wrong endpoint, method, or lease before any request", async () => {
    const fetcher = vi.fn();
    const ports = { credentials, fetcher: fetcher as unknown as typeof fetch };
    await expect(readPrivateGreenhousePosting({ ...config,
      privateBaseUrl: "https://evil.example/staging" }, scope, "GET", ports))
      .rejects.toThrow();
    await expect(readPrivateGreenhousePosting({ ...config,
      endpointId: "vpce-different" }, scope, "GET", ports)).rejects.toThrow();
    await expect(readPrivateGreenhousePosting(config, { ...scope,
      leaseToken: "../bad" }, "GET", ports)).rejects.toThrow();
    await expect(readPrivateGreenhousePosting(config, scope, "POST" as "GET", ports))
      .rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects redirects, compressed responses, and changed URLs", async () => {
    for (const option of [
      { status: 302 },
      { headers: { "content-encoding": "gzip" } },
      { url: "https://evil.example/" },
    ]) {
      const fetcher = vi.fn(async (target: URL) => reply(target, "<html></html>", option));
      await expect(readPrivateGreenhousePosting(config, scope, "GET", {
        credentials, fetcher: fetcher as unknown as typeof fetch,
      })).rejects.toThrow();
    }
  });

  it("signs HEAD without returning response bytes", async () => {
    const fetcher = vi.fn(async (target: URL, init: RequestInit) => {
      expect(init.method).toBe("HEAD");
      return reply(target, "unexpected body");
    });
    await expect(readPrivateGreenhousePosting(config, scope, "HEAD", {
      credentials, fetcher: fetcher as unknown as typeof fetch,
    })).resolves.toEqual(Buffer.alloc(0));
  });

  it("rejects declared, streamed, and non-UTF-8 oversized bodies", async () => {
    const cases = [
      (target: URL) => reply(target, "x", { headers: { "content-length": "600000" } }),
      (target: URL) => reply(target, "x".repeat(512 * 1024 + 1)),
      (target: URL) => {
        const response = new Response(Uint8Array.of(0xff), {
          headers: { "content-type": "text/html" },
        });
        Object.defineProperty(response, "url", { value: target.href });
        return response;
      },
    ];
    for (const make of cases) {
      await expect(readPrivateGreenhousePosting(config, scope, "GET", {
        credentials, fetcher: vi.fn(async (target: URL) => make(target)) as unknown as typeof fetch,
      })).rejects.toThrow();
    }
  });
});

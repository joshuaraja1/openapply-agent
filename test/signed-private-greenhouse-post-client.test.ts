import { describe, expect, it, vi } from "vitest";
import { sendInterceptedGreenhousePost } from
  "../src/cloud/signed-private-greenhouse-post-client.js";

const config = { privateBaseUrl:
  "https://abcdefghij-vpce-a1b2.execute-api.us-east-1.amazonaws.com/staging",
  region: "us-east-1", endpointId: "vpce-a1b2" };
const post = { candidateId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  leaseToken: "33333333-3333-4333-8333-333333333333",
  url: "https://boards.greenhouse.io/acme/jobs/12345/apply",
  contentType: "application/x-www-form-urlencoded",
  body: Buffer.from("first_name=Taylor") };
const credentials = async () => ({ accessKeyId: "test", secretAccessKey: "test" });

describe("signed private Greenhouse sender client", () => {
  it("IAM-signs one private request and treats 204 as captured", async () => {
    const fetcher = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const target = String(input);
      expect(target).toBe(`${config.privateBaseUrl}/greenhouse/${post.candidateId}/${post.runId}`);
      expect(init?.redirect).toBe("manual");
      expect(init?.credentials).toBe("omit");
      expect(init?.headers).toHaveProperty("authorization");
      expect(JSON.parse(Buffer.from(init?.body as Buffer).toString())).toEqual({
        leaseToken: post.leaseToken, url: post.url, contentType: post.contentType,
        bodyBase64: post.body.toString("base64"),
      });
      return { status: 204, url: target, body: null } as Response;
    });
    expect(await sendInterceptedGreenhousePost(config, post,
      { credentials, fetcher: fetcher as typeof fetch })).toBe("captured");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("treats every ambiguous post-dispatch response as reconciliation", async () => {
    const target = `${config.privateBaseUrl}/greenhouse/${post.candidateId}/${post.runId}`;
    const fetcher = vi.fn(async () => ({ status: 202, url: target, body: null } as Response));
    expect(await sendInterceptedGreenhousePost(config, post,
      { credentials, fetcher: fetcher as typeof fetch })).toBe("needs_reconciliation");
    fetcher.mockResolvedValue({ status: 302, url: target, body: null } as Response);
    expect(await sendInterceptedGreenhousePost(config, post,
      { credentials, fetcher: fetcher as typeof fetch })).toBe("needs_reconciliation");
    fetcher.mockResolvedValue({ status: 500, url: target, body: null } as Response);
    expect(await sendInterceptedGreenhousePost(config, post,
      { credentials, fetcher: fetcher as typeof fetch })).toBe("needs_reconciliation");
    fetcher.mockResolvedValue({ status: 204, url: "https://wrong.example/staging", body: null } as Response);
    expect(await sendInterceptedGreenhousePost(config, post,
      { credentials, fetcher: fetcher as typeof fetch })).toBe("needs_reconciliation");
  });

  it("treats a lost private sender response as reconciliation, never a retry signal", async () => {
    const fetcher = vi.fn(async () => { throw new Error("connection reset after dispatch"); });
    expect(await sendInterceptedGreenhousePost(config, post,
      { credentials, fetcher: fetcher as typeof fetch })).toBe("needs_reconciliation");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("rejects a changed private endpoint without network access", async () => {
    const fetcher = vi.fn();
    await expect(sendInterceptedGreenhousePost({ ...config,
      privateBaseUrl: "https://example.com/staging" }, post,
    { credentials, fetcher: fetcher as typeof fetch })).rejects.toThrow("endpoint is unavailable");
    expect(fetcher).not.toHaveBeenCalled();
  });
});

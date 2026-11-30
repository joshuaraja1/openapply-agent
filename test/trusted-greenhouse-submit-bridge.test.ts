import { describe, expect, it, vi } from "vitest";
import type { Route } from "playwright";
import { createTrustedGreenhouseSubmitBridge } from
  "../src/browser/trusted-greenhouse-submit-bridge.js";

const binding = { candidateId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  leaseToken: "33333333-3333-4333-8333-333333333333",
  postUrl: "https://boards.greenhouse.io/acme/jobs/12345/apply" };

function route(url = binding.postUrl, method = "POST", body = "first_name=Taylor") {
  const abort = vi.fn(async () => {});
  const request = { url: () => url, method: () => method,
    postDataBuffer: () => Buffer.from(body),
    allHeaders: vi.fn(async () => ({ "content-type": "application/x-www-form-urlencoded" })) };
  return { route: { request: () => request, abort } as unknown as Route, abort };
}

describe("disabled Greenhouse browser submit bridge", () => {
  it("aborts the browser request before handing one exact form to the private sender", async () => {
    const events: string[] = [];
    const send = vi.fn(async (post: { body: Uint8Array }) => {
      events.push("sender");
      expect(Buffer.from(post.body).toString()).toBe("first_name=Taylor");
      return "captured" as const;
    });
    const bridge = createTrustedGreenhouseSubmitBridge(binding, send);
    const first = route();
    first.abort.mockImplementation(async () => { events.push("abort"); });
    expect(await bridge.capture(first.route)).toBe("captured");
    expect(events).toEqual(["abort", "sender"]);
    const retry = route();
    expect(await bridge.capture(retry.route)).toBe("needs_reconciliation");
    expect(retry.abort).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
  });

  it("blocks changed destinations and never calls the sender", async () => {
    const send = vi.fn(async () => "captured" as const);
    const bridge = createTrustedGreenhouseSubmitBridge(binding, send);
    const changed = route("https://boards.greenhouse.io/acme/jobs/99999/apply");
    await expect(bridge.capture(changed.route)).rejects.toThrow("does not match");
    expect(changed.abort).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not hand off if Chromium's request could not be aborted", async () => {
    const send = vi.fn(async () => "captured" as const);
    const bridge = createTrustedGreenhouseSubmitBridge(binding, send);
    const candidate = route();
    candidate.abort.mockRejectedValue(new Error("route abort failed"));
    await expect(bridge.capture(candidate.route)).rejects.toThrow("route abort failed");
    expect(send).not.toHaveBeenCalled();
  });
});

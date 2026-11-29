import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright";
import { LocalBrowserSessionManager } from "../src/demo/browser-session-manager.js";
import type { BrowserRuntime } from "../src/browser/runtime.js";

function fixture(now: () => number = Date.now, cap = 4, ttl = 60_000) {
  const close = vi.fn(async () => {});
  const page = { url: () => "http://127.0.0.1/fixture" } as Page;
  const launch = vi.fn(async (): Promise<BrowserRuntime> => ({
    context: { newPage: async () => page } as unknown as BrowserContext,
    close,
  }));
  return { manager: new LocalBrowserSessionManager(launch, now, cap, ttl), launch, close };
}

describe("independent browser session manager", () => {
  it("parks A while B acts, fences the old worker, and resumes A after human control", async () => {
    const { manager } = fixture();
    const a = await manager.open("person-1", "application-a", { profileDirectory: "/tmp/a" });
    const b = await manager.open("person-1", "application-b", { profileDirectory: "/tmp/b" });
    const first = manager.acquireController("person-1", a.id);
    await manager.runAction("person-1", a.id, first.token, async page => expect(page.url()).toContain("fixture"));
    manager.releaseController("person-1", a.id, first.token);
    const human = manager.acquireHandoff("person-1", a.id);
    expect(() => manager.acquireController("person-1", a.id)).toThrow("controlled");
    const bWorker = manager.acquireController("person-1", b.id);
    await manager.runAction("person-1", b.id, bWorker.token, async () => "submitted");
    manager.releaseController("person-1", b.id, bWorker.token);
    await manager.runHandoffAction("person-1", a.id, human.token, async () => "solved");
    manager.releaseHandoff("person-1", a.id, human.token);
    const restartedWorker = manager.acquireController("person-1", a.id);
    expect(restartedWorker.fence).toBeGreaterThan(first.fence);
    await expect(manager.runAction("person-1", a.id, first.token, async () => "stale"))
      .rejects.toThrow("Stale browser controller");
    await manager.runAction("person-1", a.id, restartedWorker.token, async () => "resumed");
  });

  it("isolates owners and closes expired sessions without losing durable application state", async () => {
    let time = 1_000;
    const { manager, close } = fixture(() => time, 1, 100);
    const session = await manager.open("person-1", "application-a", { profileDirectory: "/tmp/a" });
    expect(() => manager.status("person-2", session.id)).toThrow("not found");
    await expect(manager.open("person-1", "application-b", { profileDirectory: "/tmp/b" }))
      .rejects.toThrow("cap reached");
    time += 101;
    await expect(manager.runAction("person-1", session.id, "stale", async () => {}))
      .rejects.toThrow("expired");
    expect(await manager.sweepExpired()).toEqual([session.id]);
    expect(close).toHaveBeenCalledOnce();
    await manager.open("person-1", "application-b", { profileDirectory: "/tmp/b" });
  });

  it("does not hand control to a human during an active worker action", async () => {
    const { manager } = fixture();
    const session = await manager.open("person-1", "application-a", { profileDirectory: "/tmp/a" });
    const worker = manager.acquireController("person-1", session.id);
    let finish!: () => void;
    const ongoing = manager.runAction("person-1", session.id, worker.token,
      () => new Promise<void>(resolve => { finish = resolve; }));
    expect(() => manager.acquireHandoff("person-1", session.id)).toThrow("controlled");
    finish();
    await ongoing;
    manager.releaseController("person-1", session.id, worker.token);
    expect(manager.acquireHandoff("person-1", session.id).token).toBeTruthy();
  });

  it("rejects a delayed final-action gate after the controller lease expires", async () => {
    let time = 1_000;
    const { manager } = fixture(() => time);
    const session = await manager.open("person-1", "application-a", { profileDirectory: "/tmp/a" });
    const lease = manager.acquireController("person-1", session.id, 1_000);
    let externalSubmitCount = 0;
    await expect(manager.runAction("person-1", session.id, lease.token, async () => {
      // A slow review step completes after the lease has expired. The owner
      // checks the fence immediately before an external submit operation.
      time += 1_001;
      manager.renewController("person-1", session.id, lease.token, 30_000);
      externalSubmitCount++;
    })).rejects.toThrow("Stale browser controller");
    expect(externalSubmitCount).toBe(0);
  });

  it("rejects a delayed human challenge click after handoff expiry", async () => {
    let time = 1_000;
    const { manager } = fixture(() => time);
    const session = await manager.open("person-1", "application-a", { profileDirectory: "/tmp/a" });
    const handoff = manager.acquireHandoff("person-1", session.id, 1_000);
    let challengeClicks = 0;
    await expect(manager.runHandoffAction("person-1", session.id, handoff.token, async () => {
      time += 1_001;
      manager.assertHandoffActive("person-1", session.id, handoff.token);
      challengeClicks++;
    })).rejects.toThrow("Handoff access expired or revoked");
    expect(challengeClicks).toBe(0);
  });

  it("retains an expired session record if browser cleanup fails and retries cleanup", async () => {
    let time = 1_000;
    let closes = 0;
    const launch = vi.fn(async (): Promise<BrowserRuntime> => ({
      context: { newPage: async () => ({ url: () => "about:blank" }) } as unknown as BrowserContext,
      async close() { closes++; if (closes === 1) throw new Error("transient close failure"); },
    }));
    const manager = new LocalBrowserSessionManager(launch, () => time, 1, 100);
    const session = await manager.open("person-1", "application-a", { profileDirectory: "/tmp/a" });
    time += 101;
    await expect(manager.sweepExpired()).rejects.toThrow("transient close failure");
    expect(closes).toBe(1);
    expect(await manager.sweepExpired()).toEqual([session.id]);
    expect(closes).toBe(2);
  });
});

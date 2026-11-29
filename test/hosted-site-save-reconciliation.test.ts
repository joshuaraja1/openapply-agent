import { describe, expect, it, vi } from "vitest";
import { reconcileHostedSiteSave, sweepDueHostedSiteSaves }
  from "../src/cloud/hosted-site-save-reconciliation.js";
import { encodeHostedSiteSession } from "../src/cloud/hosted-site-session.js";

const candidateId = "a0000000-0000-4000-8000-000000000001";
const handoffId = "b0000000-0000-4000-8000-000000000002";
const artifactId = "c0000000-0000-4000-8000-000000000003";
const siteHost = "job-boards.greenhouse.io";
const ownerTaskArn = "arn:aws:ecs:us-east-1:123456789012:task/reviewed/abc123";
const now = new Date("2026-11-29T15:04:00.000Z");
const intent = { candidateId, handoffId, artifactId, siteHost, ownerTaskArn,
  state: "saving" as const };
const active = { candidateId, artifactId, siteHost, revision: 1,
  state: "active" as const };

function fixture() {
  const events: string[] = [];
  const plaintext = encodeHostedSiteSession({ version: 1, candidateId, artifactId,
    siteHost, capturedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 86400_000).toISOString(),
    browserState: { cookies: [], origins: [] } },
  { candidateId, artifactId, siteHost }, now);
  const intents = { read: vi.fn(async () => intent),
    markSaved: vi.fn(async () => { events.push("saved"); }),
    beginAbortSave: vi.fn(async () => { events.push("fence"); }),
    completeAbortSave: vi.fn(async () => { events.push("aborted"); }) };
  const registry = { read: vi.fn(async () => null as typeof active | null),
    revoke: vi.fn(async () => { events.push("revoke"); }),
    confirmPurged: vi.fn(async () => { events.push("purged"); }) };
  const vault = { readSiteSession: vi.fn(async () => Buffer.from(plaintext)),
    deleteSiteSession: vi.fn(async () => { events.push("delete"); }) };
  const stopOwner = vi.fn(async () => { events.push("stop-owner"); });
  const stopBrowsers = { stopAndWait: vi.fn(async () => { events.push("stop-browser"); }) };
  const candidateStatus = vi.fn(async (): Promise<"active" | "deleted"> => "active");
  const ports = { intents, registry, vault, stopOwner, stopBrowsers, candidateStatus };
  return { ports, events, intents, registry, vault, stopOwner,
    stopBrowsers, candidateStatus };
}

describe("site save recovery", () => {
  it("settles only an exact active row with a readable encrypted object", async () => {
    const f = fixture();
    f.registry.read.mockResolvedValue(active);
    expect(await reconcileHostedSiteSave(candidateId, handoffId, f.ports as never,
      () => now)).toBe("settled");
    expect(f.events).toEqual(["stop-owner", "saved"]);
    expect(f.vault.deleteSiteSession).not.toHaveBeenCalled();
  });

  it("fences activation, proves the owner stopped, then purges an orphan", async () => {
    const f = fixture();
    expect(await reconcileHostedSiteSave(candidateId, handoffId, f.ports as never,
      () => now)).toBe("aborted");
    expect(f.events).toEqual(["fence", "stop-owner", "delete", "aborted"]);
  });

  it("re-reads after fencing and revokes a transaction that won the first-read race", async () => {
    const f = fixture();
    f.registry.read.mockResolvedValueOnce(null).mockResolvedValue(active);
    expect(await reconcileHostedSiteSave(candidateId, handoffId, f.ports as never,
      () => now)).toBe("aborted");
    expect(f.events).toEqual(["fence", "stop-owner", "revoke",
      "stop-browser", "delete", "purged", "aborted"]);
  });

  it("leaves the aborting intent and object when owner stop is uncertain", async () => {
    const f = fixture();
    f.stopOwner.mockRejectedValueOnce(new Error("ECS state unknown"));
    await expect(reconcileHostedSiteSave(candidateId, handoffId, f.ports as never,
      () => now)).rejects.toThrow("ECS state unknown");
    expect(f.events).toEqual(["fence"]);
    expect(f.vault.deleteSiteSession).not.toHaveBeenCalled();
    expect(f.intents.completeAbortSave).not.toHaveBeenCalled();
  });

  it("keeps a valid active session due until the sign-in owner is STOPPED", async () => {
    const f = fixture();
    f.registry.read.mockResolvedValue(active);
    f.stopOwner.mockRejectedValueOnce(new Error("still running"));
    await expect(reconcileHostedSiteSave(candidateId, handoffId, f.ports as never,
      () => now)).rejects.toThrow("still running");
    expect(f.intents.markSaved).not.toHaveBeenCalled();
    expect(f.intents.beginAbortSave).not.toHaveBeenCalled();
    expect(f.vault.deleteSiteSession).not.toHaveBeenCalled();
  });

  it("keeps an active session unchanged when vault read fails ambiguously", async () => {
    const f = fixture();
    f.registry.read.mockResolvedValue(active);
    f.vault.readSiteSession.mockRejectedValueOnce(new Error("S3 timeout"));
    await expect(reconcileHostedSiteSave(candidateId, handoffId, f.ports as never,
      () => now)).rejects.toThrow("S3 timeout");
    expect(f.intents.markSaved).not.toHaveBeenCalled();
    expect(f.intents.beginAbortSave).not.toHaveBeenCalled();
    expect(f.vault.deleteSiteSession).not.toHaveBeenCalled();
  });

  it("does not settle a deleted job seeker's exact active session", async () => {
    const f = fixture();
    f.candidateStatus.mockResolvedValueOnce("deleted");
    f.registry.read.mockResolvedValue(active);
    expect(await reconcileHostedSiteSave(candidateId, handoffId, f.ports as never,
      () => now)).toBe("aborted");
    expect(f.intents.markSaved).not.toHaveBeenCalled();
    expect(f.registry.revoke).toHaveBeenCalled();
  });

  it("advances the durable cursor before processing a failing save", async () => {
    const f = fixture();
    const cursor = { pk: `CANDIDATE#${candidateId}`, sk: `CONNECT#${handoffId}`,
      lifecycleState: "SAVING" as const, lifecycleDueEpoch: 1_800_000_000 };
    const intents = Object.assign(f.intents, {
      readSweepCursor: vi.fn(async () => ({ version: 3 })),
      listDueSaves: vi.fn(async () => ({ rows: [intent], cursor })),
      advanceSweepCursor: vi.fn(async () => { f.events.push("advance"); }),
    });
    f.stopOwner.mockRejectedValueOnce(new Error("task unknown"));
    expect(await sweepDueHostedSiteSaves({ ...f.ports, intents } as never,
      () => now)).toEqual({ scanned: 1, settled: 0, aborted: 0, failed: 1 });
    expect(f.events).toEqual(["advance", "fence"]);
  });
});

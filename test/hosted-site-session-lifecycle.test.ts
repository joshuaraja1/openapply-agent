import { describe, expect, it, vi } from "vitest";
import { disconnectHostedSiteSession, loadHostedSiteSession } from
  "../src/cloud/hosted-site-session-lifecycle.js";
import { encodeHostedSiteSession } from "../src/cloud/hosted-site-session.js";

const candidateId = "a0000000-0000-4000-8000-000000000001";
const artifactId = "b0000000-0000-4000-8000-000000000002";
const siteHost = "job-boards.greenhouse.io";
const binding = { candidateId, artifactId, siteHost, revision: 3 };
const now = new Date("2026-11-29T12:00:00.000Z");

function fixture() {
  const calls: string[] = [];
  const row = { pk: `CANDIDATE#${candidateId}`, sk: `SITE#${siteHost}`,
    ...binding, state: "active" as "active" | "revoked",
    createdAtEpoch: 1, expiresAtEpoch: 2_000_000_000, purgeComplete: false };
  const registry = {
    read: vi.fn(async () => ({ ...row })),
    revoke: vi.fn(async () => { calls.push("revoke"); row.state = "revoked"; }),
    confirmPurged: vi.fn(async () => { calls.push("confirm"); row.purgeComplete = true; }),
    requireActive: vi.fn(async () => {
      calls.push("active");
      if (row.state !== "active") throw new Error("Site session grant is revoked or expired");
      return row;
    }),
  };
  const state = { version: 1 as const, candidateId, artifactId, siteHost,
    capturedAt: now.toISOString(), expiresAt: "2026-12-06T12:00:00.000Z",
    browserState: { cookies: [], origins: [] } };
  const vault = {
    deleteSiteSession: vi.fn(async () => { calls.push("purge"); }),
    readSiteSession: vi.fn(async () => { calls.push("read");
      return encodeHostedSiteSession(state, binding, now); }),
  };
  const tasks = { stopAndWait: vi.fn(async () => { calls.push("stop"); }) };
  return { calls, row, registry, vault, tasks };
}

describe("hosted site session lifecycle", () => {
  it("tombstones, stops tasks, purges all object versions, then confirms", async () => {
    const f = fixture();
    expect(await disconnectHostedSiteSession(binding, f, 1_795_953_600)).toBe("revoked");
    expect(f.calls).toEqual(["revoke", "stop", "purge", "confirm"]);
    expect(f.row.purgeComplete).toBe(true);
  });

  it("leaves a tombstone if task stop fails and resumes cleanup on retry", async () => {
    const f = fixture();
    f.tasks.stopAndWait.mockImplementationOnce(async () => { f.calls.push("stop");
      throw new Error("ECS state unknown"); });
    await expect(disconnectHostedSiteSession(binding, f)).rejects.toThrow("ECS state unknown");
    expect(f.calls).toEqual(["revoke", "stop"]);
    await disconnectHostedSiteSession(binding, f);
    expect(f.calls).toEqual(["revoke", "stop", "stop", "purge", "confirm"]);
  });

  it("keeps revocation durable when encrypted version purge fails", async () => {
    const f = fixture();
    f.vault.deleteSiteSession.mockImplementationOnce(async () => {
      f.calls.push("purge"); throw new Error("S3 version purge incomplete"); });
    await expect(disconnectHostedSiteSession(binding, f)).rejects.toThrow("purge incomplete");
    expect(f.calls).toEqual(["revoke", "stop", "purge"]);
    expect(f.row.state).toBe("revoked");
    await disconnectHostedSiteSession(binding, f);
    expect(f.calls).toEqual(["revoke", "stop", "purge", "stop", "purge", "confirm"]);
  });

  it("does not revoke a new generation with a stale disconnect request", async () => {
    const f = fixture();
    f.row.revision = 4;
    await expect(disconnectHostedSiteSession(binding, f)).rejects.toThrow("binding changed");
    expect(f.calls).toEqual([]);
  });

  it("rechecks registry after decrypt and fails when revocation races", async () => {
    const f = fixture();
    f.vault.readSiteSession.mockImplementationOnce(async () => {
      f.calls.push("read"); f.row.state = "revoked";
      return encodeHostedSiteSession({ version: 1, candidateId, artifactId, siteHost,
        capturedAt: now.toISOString(), expiresAt: "2026-12-06T12:00:00.000Z",
        browserState: { cookies: [], origins: [] } }, binding, now);
    });
    await expect(loadHostedSiteSession(binding, f, () => now)).rejects.toThrow("revoked");
    expect(f.calls).toEqual(["active", "read", "active"]);
  });

  it("returns only an active exact-bound session", async () => {
    const f = fixture();
    const session = await loadHostedSiteSession(binding, f, () => now);
    expect(session).toMatchObject({ candidateId, artifactId, siteHost });
    expect(f.calls).toEqual(["active", "read", "active"]);
  });
});

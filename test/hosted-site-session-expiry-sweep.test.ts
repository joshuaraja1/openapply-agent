import { describe, expect, it, vi } from "vitest";
import { sweepExpiredHostedSiteSessions } from
  "../src/cloud/hosted-site-session-expiry-sweep.js";
import type { SiteSessionDueCursor } from
  "../src/cloud/aws-hosted-site-session-registry.js";

const candidateId = "a0000000-0000-4000-8000-000000000001";
const artifactId = "b0000000-0000-4000-8000-000000000002";
const siteHost = "job-boards.greenhouse.io";
const due = { pk: `CANDIDATE#${candidateId}`, sk: `SITE#${siteHost}`,
  candidateId, artifactId, siteHost, revision: 1, state: "active" as "active" | "revoked",
  createdAtEpoch: 1, expiresAtEpoch: 100, lifecycleState: "ACTIVE" as "ACTIVE" | "REVOKED",
  lifecycleDueEpoch: 100, purgeComplete: false };

function fixture() {
  const calls: string[] = [];
  const current = { ...due };
  const cursors = new Map<string, { version: number; cursor?: {
    pk: string; sk: string; lifecycleState: "ACTIVE" | "REVOKED";
    lifecycleDueEpoch: number } }>();
  const registry = {
    listDue: vi.fn(async (state: "ACTIVE" | "REVOKED", _now: number, _limit: number,
      _cursor?: SiteSessionDueCursor): Promise<{ rows: (typeof due)[];
        cursor?: SiteSessionDueCursor }> =>
      ({ rows: state === "ACTIVE" ? [due] : [] })),
    readSweepCursor: vi.fn(async (state: "ACTIVE" | "REVOKED") =>
      cursors.get(state) ?? { version: 0 }),
    advanceSweepCursor: vi.fn(async (state: "ACTIVE" | "REVOKED", prior: number,
      cursor: { pk: string; sk: string; lifecycleState: "ACTIVE" | "REVOKED";
        lifecycleDueEpoch: number } | undefined) => {
      if ((cursors.get(state)?.version ?? 0) !== prior) throw new Error("cursor conflict");
      cursors.set(state, { version: prior + 1, ...(cursor ? { cursor } : {}) });
    }),
    read: vi.fn(async (_candidateId: string, _site: string): Promise<typeof due | null> =>
      ({ ...current })),
    revoke: vi.fn(async () => { calls.push("revoke"); current.state = "revoked";
      current.lifecycleState = "REVOKED"; }),
    confirmPurged: vi.fn(async () => { calls.push("confirm"); current.purgeComplete = true; }),
  };
  const tasks = { stopAndWait: vi.fn(async () => { calls.push("stop"); }) };
  const vault = { deleteSiteSession: vi.fn(async () => { calls.push("purge"); }) };
  return { calls, current, cursors, registry, tasks, vault };
}

describe("bounded hosted site session expiry sweep", () => {
  it("tombstones an expired active session before stop and purge", async () => {
    const f = fixture();
    expect(await sweepExpiredHostedSiteSessions(f, 200)).toEqual({ examined: 1,
      purged: 1, skipped: 0 });
    expect(f.calls).toEqual(["revoke", "stop", "purge", "confirm"]);
  });

  it("skips a renewed generation from an eventually consistent GSI hint", async () => {
    const f = fixture();
    f.current.revision = 2;
    f.current.expiresAtEpoch = 300;
    expect(await sweepExpiredHostedSiteSessions(f, 200)).toEqual({ examined: 1,
      purged: 0, skipped: 1 });
    expect(f.calls).toEqual([]);
  });

  it("retries a revoked session after an earlier task-stop failure", async () => {
    const f = fixture();
    f.current.state = "revoked";
    f.current.lifecycleState = "REVOKED";
    f.registry.listDue.mockImplementation(async state => ({ rows: state === "REVOKED"
      ? [{ ...due, state: "revoked", lifecycleState: "REVOKED",
        lifecycleDueEpoch: 110, revokedAtEpoch: 110 }] : [] }));
    await sweepExpiredHostedSiteSessions(f, 200);
    expect(f.calls).toEqual(["stop", "purge", "confirm"]);
  });

  it("keeps processing other sites and reports a failed cleanup", async () => {
    const f = fixture();
    const second = { ...due, siteHost: "boards.example.com",
      sk: "SITE#boards.example.com" };
    f.registry.listDue.mockImplementation(async state => ({ rows: state === "ACTIVE"
      ? [due, second] : [] }));
    f.registry.read.mockImplementation(async (_candidateId, site) =>
      ({ ...due, siteHost: site, sk: `SITE#${site}` }));
    f.tasks.stopAndWait.mockImplementationOnce(async () => {
      f.calls.push("stop"); throw new Error("ECS pending"); });
    await expect(sweepExpiredHostedSiteSessions(f, 200)).rejects.toThrow("1 of 2 failed");
    expect(f.registry.revoke).toHaveBeenCalledTimes(2);
    expect(f.vault.deleteSiteSession).toHaveBeenCalledTimes(1);
  });

  it("caps index pagination at four pages per lifecycle state", async () => {
    const f = fixture();
    f.registry.listDue.mockImplementation(async state => ({ rows: [due],
      cursor: { pk: "next", sk: "next", lifecycleState: state,
        lifecycleDueEpoch: 100 } }));
    const result = await sweepExpiredHostedSiteSessions(f, 200);
    expect(f.registry.listDue).toHaveBeenCalledTimes(8);
    expect(result).toEqual({ examined: 8, purged: 1, skipped: 7 });
  });

  it("does not process fetched rows when cursor CAS loses to another sweep", async () => {
    const f = fixture();
    f.registry.advanceSweepCursor.mockImplementationOnce(async () => {
      throw new Error("ConditionalCheckFailedException"); });
    await expect(sweepExpiredHostedSiteSessions(f, 200))
      .rejects.toThrow("ConditionalCheckFailedException");
    expect(f.calls).toEqual([]);
  });

  it("advances past 100 persistent failures and reaches row 101 on the next tick", async () => {
    const f = fixture();
    const rows = Array.from({ length: 101 }, (_, index) => {
      const id = `${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000001`;
      return { ...due, candidateId: id, pk: `CANDIDATE#${id}`,
        state: "revoked" as const, lifecycleState: "REVOKED" as const,
        lifecycleDueEpoch: 110, revokedAtEpoch: 110 };
    });
    f.registry.listDue.mockImplementation(async (state, _now, limit, cursor) => {
      if (state === "ACTIVE") return { rows: [] };
      const start = cursor ? rows.findIndex(row => row.pk === cursor.pk) + 1 : 0;
      const page = rows.slice(start, start + limit);
      const last = page.at(-1);
      return { rows: page, ...(last && start + limit < rows.length ? { cursor: {
        pk: last.pk, sk: last.sk, lifecycleState: "REVOKED" as const,
        lifecycleDueEpoch: 110 } } : {}) };
    });
    f.registry.read.mockImplementation(async id => rows.find(row => row.candidateId === id) ?? null);
    const read = f.registry.read;
    f.tasks.stopAndWait.mockImplementation(async () => { throw new Error("ECS unavailable"); });
    await expect(sweepExpiredHostedSiteSessions(f, 200)).rejects.toThrow("100 of 100 failed");
    expect(f.cursors.get("REVOKED")?.cursor?.pk).toBe(rows[99]!.pk);
    await expect(sweepExpiredHostedSiteSessions(f, 200)).rejects.toThrow("1 of 1 failed");
    expect(read).toHaveBeenCalledWith(rows[100]!.candidateId, siteHost);
    expect(f.cursors.get("REVOKED")?.cursor).toBeUndefined(); // wraps after row 101
  });
});

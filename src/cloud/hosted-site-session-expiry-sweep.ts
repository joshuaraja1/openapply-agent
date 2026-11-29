import type { CandidateVault } from "./candidate-vault.js";
import type { DynamoHostedSiteSessionRegistry, HostedSiteSessionRow,
  SiteSessionDueCursor } from
  "./aws-hosted-site-session-registry.js";
import { disconnectHostedSiteSession, type SiteSessionTaskStopPort } from
  "./hosted-site-session-lifecycle.js";

const PAGE_LIMIT = 25;
const MAX_PAGES_PER_STATE = 4;

export interface SiteSessionSweepPorts {
  registry: Pick<DynamoHostedSiteSessionRegistry,
    "listDue" | "readSweepCursor" | "advanceSweepCursor"
    | "read" | "revoke" | "confirmPurged">;
  vault: Pick<CandidateVault, "deleteSiteSession">;
  tasks: SiteSessionTaskStopPort;
}

/** Intended for a disabled staging schedule until task-stop and account IAM
 * wiring are reviewed. Never trusts an eventually consistent GSI row alone. */
export async function sweepExpiredHostedSiteSessions(ports: SiteSessionSweepPorts,
  nowEpoch = Math.floor(Date.now() / 1000)): Promise<{
    examined: number; purged: number; skipped: number }> {
  if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1) {
    throw new Error("Site session sweep clock is invalid");
  }
  const hints: HostedSiteSessionRow[] = [];
  for (const state of ["ACTIVE", "REVOKED"] as const) {
    const saved = await ports.registry.readSweepCursor(state);
    let cursor: SiteSessionDueCursor | undefined = saved.cursor;
    for (let page = 0; page < MAX_PAGES_PER_STATE; page++) {
      const result = await ports.registry.listDue(state, nowEpoch, PAGE_LIMIT, cursor);
      hints.push(...result.rows);
      cursor = result.cursor;
      if (!cursor) break;
    }
    // Advance before cleanup, including when some objects will remain
    // tombstoned for retry. At the end of the index, clear the cursor to wrap.
    await ports.registry.advanceSweepCursor(state, saved.version, cursor, nowEpoch);
  }
  let purged = 0;
  let skipped = 0;
  let failed = 0;
  const seen = new Set<string>();
  for (const hint of hints) {
    const identity = `${hint.candidateId}/${hint.siteHost}/${hint.revision}`;
    if (seen.has(identity)) { skipped++; continue; }
    seen.add(identity);
    try {
      const row = await ports.registry.read(hint.candidateId, hint.siteHost);
      if (!row || row.artifactId !== hint.artifactId || row.revision !== hint.revision
        || row.purgeComplete || (row.state === "active" && row.expiresAtEpoch > nowEpoch)) {
        skipped++;
        continue;
      }
      await disconnectHostedSiteSession({ candidateId: row.candidateId,
        siteHost: row.siteHost, artifactId: row.artifactId, revision: row.revision },
      ports, nowEpoch);
      purged++;
    } catch {
      // Continue draining other job seekers. The tombstone remains for retry;
      // report a failed invocation without leaking AWS errors or session data.
      failed++;
    }
  }
  if (failed) throw new Error(`Site session sweep incomplete: ${failed} of ${hints.length} failed`);
  return { examined: hints.length, purged, skipped };
}

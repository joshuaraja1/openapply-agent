import type { CandidateVault } from "./candidate-vault.js";
import type { DynamoSiteConnectIntents } from "./aws-site-connect-intent.js";
import type { DynamoHostedSiteSessionRegistry } from "./aws-hosted-site-session-registry.js";
import { decodeHostedSiteSession } from "./hosted-site-session.js";
import { disconnectHostedSiteSession, type SiteSessionTaskStopPort }
  from "./hosted-site-session-lifecycle.js";

/** Account-side recovery. Only a trusted caller may supply these ports. The
 * owner stop must prove ECS STOPPED; an unknown response leaves the encrypted
 * object and aborting intent for another attempt. */
export interface SiteSaveReconciliationPorts {
    intents: Pick<DynamoSiteConnectIntents,
      "read" | "markSaved" | "beginAbortSave" | "completeAbortSave">;
    registry: Pick<DynamoHostedSiteSessionRegistry,
      "read" | "revoke" | "confirmPurged">;
    vault: Pick<CandidateVault, "readSiteSession" | "deleteSiteSession">;
    stopOwner(candidateId: string, ownerTaskArn: string): Promise<void>;
    stopBrowsers: SiteSessionTaskStopPort;
    /** Strongly reads the permanent deletion marker; ambiguity must throw. */
    candidateStatus(candidateId: string): Promise<"active" | "deleted">;
}

export async function reconcileHostedSiteSave(candidateId: string, handoffId: string,
  ports: SiteSaveReconciliationPorts,
  clock: () => Date = () => new Date()): Promise<"settled" | "aborted" | "unchanged"> {
  const intent = await ports.intents.read(candidateId, handoffId);
  if (!intent || intent.state === "saved" || intent.state === "aborted") return "unchanged";
  if ((intent.state !== "saving" && intent.state !== "aborting")
    || !intent.artifactId || !intent.ownerTaskArn) return "unchanged";
  const status = await ports.candidateStatus(candidateId);
  const current = await ports.registry.read(candidateId, intent.siteHost);
  const exactActive = current?.state === "active"
    && current.artifactId === intent.artifactId;
  if (intent.state === "saving" && status === "active" && exactActive && current) {
    // Verify the exact encrypted object, not just the registry pointer. A
    // partially written or missing object cannot be reported as saved.
    let objectValid = false;
    const bytes = await ports.vault.readSiteSession(candidateId, intent.artifactId);
    try {
      decodeHostedSiteSession(bytes, { candidateId, siteHost: intent.siteHost,
        artifactId: intent.artifactId }, clock());
      objectValid = true;
    } catch {
      // An authenticated but invalid object cannot support a live session.
    } finally { bytes.fill(0); }
    if (objectValid) {
      // Do not remove the due-index entry while the sign-in owner can still
      // be running with a live browser and credentials in memory.
      await ports.stopOwner(candidateId, intent.ownerTaskArn);
      try {
        await ports.intents.markSaved(candidateId, handoffId, intent.artifactId,
          intent.siteHost, current.revision, Math.floor(clock().getTime() / 1000));
      } catch (error) {
        const reread = await ports.intents.read(candidateId, handoffId);
        if (reread?.state !== "saved" || reread.artifactId !== intent.artifactId) throw error;
      }
      return "settled";
    }
  }

  if (intent.state === "saving") {
    // The activation transaction checks this exact state. Once this CAS wins,
    // a late Dynamo response or late upload cannot activate the object.
    await ports.intents.beginAbortSave(candidateId, handoffId, intent.artifactId);
  }
  await ports.stopOwner(candidateId, intent.ownerTaskArn);
  // A transaction can commit between the first read and the abort CAS. The
  // CAS serializes with its intent check; this second strong read sees it.
  const afterFence = await ports.registry.read(candidateId, intent.siteHost);
  if (afterFence?.artifactId === intent.artifactId
    && afterFence.state === "active") {
    await disconnectHostedSiteSession({ candidateId, siteHost: intent.siteHost,
      artifactId: intent.artifactId, revision: afterFence.revision }, {
      registry: ports.registry, vault: ports.vault, tasks: ports.stopBrowsers },
    Math.floor(clock().getTime() / 1000));
  } else if (afterFence?.artifactId === intent.artifactId
    && afterFence.state === "revoked" && !afterFence.purgeComplete) {
    await disconnectHostedSiteSession({ candidateId, siteHost: intent.siteHost,
      artifactId: intent.artifactId, revision: afterFence.revision }, {
      registry: ports.registry, vault: ports.vault, tasks: ports.stopBrowsers },
    Math.floor(clock().getTime() / 1000));
  } else {
    await ports.vault.deleteSiteSession(candidateId, intent.artifactId);
  }
  await ports.intents.completeAbortSave(candidateId, handoffId, intent.artifactId);
  return "aborted";
}

/** Bounded scheduled pass. The cursor advances durably before side effects so
 * one broken site never starves all later sessions. A later pass wraps. */
export async function sweepDueHostedSiteSaves(ports: SiteSaveReconciliationPorts & {
  intents: SiteSaveReconciliationPorts["intents"] & Pick<DynamoSiteConnectIntents,
    "listDueSaves" | "readSweepCursor" | "advanceSweepCursor">;
}, clock: () => Date = () => new Date()): Promise<{
  scanned: number; settled: number; aborted: number; failed: number }> {
  const nowEpoch = Math.floor(clock().getTime() / 1000);
  const { version, cursor } = await ports.intents.readSweepCursor();
  const due = await ports.intents.listDueSaves(nowEpoch, 25, cursor);
  await ports.intents.advanceSweepCursor(version, due.cursor, nowEpoch);
  let settled = 0;
  let aborted = 0;
  let failed = 0;
  for (const hint of due.rows) {
    try {
      const result = await reconcileHostedSiteSave(hint.candidateId,
        hint.handoffId, ports, clock);
      if (result === "settled") settled++;
      if (result === "aborted") aborted++;
    } catch { failed++; }
  }
  return { scanned: due.rows.length, settled, aborted, failed };
}

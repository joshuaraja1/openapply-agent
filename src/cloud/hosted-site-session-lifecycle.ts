import type { CandidateVault } from "./candidate-vault.js";
import { decodeHostedSiteSession, type HostedSiteSession } from "./hosted-site-session.js";
import type { DynamoHostedSiteSessionRegistry } from "./aws-hosted-site-session-registry.js";
import type { ECSClient } from "@aws-sdk/client-ecs";
import { stopCandidateFargateTask, type DynamoFargateLaunchStore,
  type FargateStopConfig } from "./fargate-launcher.js";

export interface SiteSessionTaskStopPort {
  /** Must wait for every task that could have loaded this site state to reach
   * STOPPED. An unknown/ambiguous ECS state is a failure, not success. */
  stopAndWait(candidateId: string, siteHost: string): Promise<void>;
}

/** Reuses the candidate deletion gate, including ambiguous ECS/slot checks.
 * A STOPPING observation leaves the registry tombstoned for the next sweep. */
export function createFargateSiteSessionTaskStop(config: FargateStopConfig,
  store: DynamoFargateLaunchStore, ecs: Pick<ECSClient, "send">): SiteSessionTaskStopPort {
  return { async stopAndWait(candidateId: string) {
    const outcome = await stopCandidateFargateTask(candidateId, config, { store, ecs });
    if (outcome !== "stopped") throw new Error("Site session task stop is pending");
  } };
}

export interface SiteSessionBinding {
  candidateId: string; siteHost: string; artifactId: string; revision: number;
}

/** Once a registry row is tombstoned, no fresh load can start. An already
 * running task is stopped before all S3 object versions are purged. A failed
 * stop or purge leaves the tombstone so a later retry can finish safely. */
export async function disconnectHostedSiteSession(binding: SiteSessionBinding,
  ports: { registry: Pick<DynamoHostedSiteSessionRegistry,
    "read" | "revoke" | "confirmPurged">;
    vault: Pick<CandidateVault, "deleteSiteSession">;
    tasks: SiteSessionTaskStopPort }, nowEpoch = Math.floor(Date.now() / 1000)):
  Promise<"absent" | "revoked"> {
  const row = await ports.registry.read(binding.candidateId, binding.siteHost);
  if (!row) return "absent";
  if (row.artifactId !== binding.artifactId || row.revision !== binding.revision) {
    throw new Error("Site session binding changed");
  }
  if (row.state === "active") {
    await ports.registry.revoke(binding.candidateId, binding.siteHost,
      binding.revision, binding.artifactId, nowEpoch);
  } else if (row.purgeComplete) {
    return "revoked";
  }
  await ports.tasks.stopAndWait(binding.candidateId, binding.siteHost);
  await ports.vault.deleteSiteSession(binding.candidateId, binding.artifactId);
  await ports.registry.confirmPurged(binding.candidateId, binding.siteHost,
    binding.revision, binding.artifactId, nowEpoch);
  return "revoked";
}

/** Rechecks the durable row around decryption. Call requireActive again
 * immediately before a site action; a concurrent disconnect can still win
 * after this function returns. */
export async function loadHostedSiteSession(binding: SiteSessionBinding,
  ports: { registry: Pick<DynamoHostedSiteSessionRegistry, "requireActive">;
    vault: Pick<CandidateVault, "readSiteSession"> },
  clock: () => Date = () => new Date()): Promise<HostedSiteSession> {
  await ports.registry.requireActive(binding.candidateId, binding.siteHost,
    binding.artifactId, binding.revision, Math.floor(clock().getTime() / 1000));
  const bytes = await ports.vault.readSiteSession(binding.candidateId, binding.artifactId);
  try {
    const state = decodeHostedSiteSession(bytes, binding, clock());
    await ports.registry.requireActive(binding.candidateId, binding.siteHost,
      binding.artifactId, binding.revision, Math.floor(clock().getTime() / 1000));
    return state;
  } finally { bytes.fill(0); }
}

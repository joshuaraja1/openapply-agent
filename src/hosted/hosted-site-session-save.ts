import { randomUUID } from "node:crypto";
import type { CandidateVault } from "../cloud/candidate-vault.js";
import type { DynamoHostedSiteSessionRegistry } from "../cloud/aws-hosted-site-session-registry.js";
import type { DynamoSiteConnectIntents } from "../cloud/aws-site-connect-intent.js";
import { canonicalSiteHost, encodeHostedSiteSession } from "../cloud/hosted-site-session.js";

export interface TrustedSiteBrowserCapture {
  taskArn: string;
  capturedAt: string;
  browserState: { cookies: unknown[]; origins: unknown[] };
}

/** Trusted account/owner service only. No public request supplies browser
 * state, a task ARN, or an artifact ID. The capture port must authenticate the
 * exact reviewed ECS task and return state from that task's private browser. */
export async function saveHostedSiteSession(candidateId: string, handoffId: string,
  siteHostInput: string, ports: {
    intents: Pick<DynamoSiteConnectIntents,
      "requireConsented" | "reserveSave" | "requireSaving" | "markSaved" | "abortSave">;
    registry: Pick<DynamoHostedSiteSessionRegistry,
      "read" | "activateFirst" | "activateAfterPurge">;
    vault: Pick<CandidateVault, "putSiteSession" | "deleteSiteSession">;
    assertCandidateActive(candidateId: string): Promise<void>;
    capture(candidateId: string, handoffId: string,
      siteHost: string, expectedTaskArn: string): Promise<TrustedSiteBrowserCapture>;
  }, clock: () => Date = () => new Date()): Promise<{ artifactId: string; expiresAt: string }> {
  const siteHost = canonicalSiteHost(siteHostInput);
  const now = clock();
  const nowEpoch = Math.floor(now.getTime() / 1000);
  await ports.assertCandidateActive(candidateId);
  const intent = await ports.intents.requireConsented(candidateId, handoffId, siteHost, nowEpoch);
  if (!intent.ownerTaskArn) throw new Error("Site capture task is unavailable");
  const prior = await ports.registry.read(candidateId, siteHost);
  if (prior && (prior.state !== "revoked" || !prior.purgeComplete)) {
    throw new Error("Site session is already active or being purged");
  }
  const captured = await ports.capture(candidateId, handoffId, siteHost, intent.ownerTaskArn);
  if (captured.taskArn !== intent.ownerTaskArn) throw new Error("Site capture task changed");
  await ports.assertCandidateActive(candidateId);
  await ports.intents.requireConsented(candidateId, handoffId, siteHost,
    Math.floor(clock().getTime() / 1000));
  const artifactId = randomUUID();
  const capturedEpoch = Date.parse(captured.capturedAt);
  const expiresAt = new Date(capturedEpoch + 30 * 86400 * 1000).toISOString();
  const plaintext = encodeHostedSiteSession({ version: 1, candidateId, artifactId,
    siteHost, capturedAt: captured.capturedAt, expiresAt,
    browserState: captured.browserState }, { candidateId, artifactId, siteHost }, clock());
  try {
    await ports.intents.reserveSave(candidateId, handoffId, siteHost, artifactId, nowEpoch);
  } catch (error) { plaintext.fill(0); throw error; }
  let activated = false;
  try {
    await ports.vault.putSiteSession(candidateId, artifactId, plaintext);
    await ports.assertCandidateActive(candidateId);
    await ports.intents.requireSaving(candidateId, handoffId, siteHost,
      artifactId, intent.ownerTaskArn, Math.floor(clock().getTime() / 1000));
    const activationEpoch = Math.floor(clock().getTime() / 1000);
    if (!prior) await ports.registry.activateFirst(candidateId, siteHost, artifactId,
      activationEpoch, Math.floor(Date.parse(expiresAt) / 1000));
    else await ports.registry.activateAfterPurge(candidateId, siteHost, prior.revision,
      artifactId, activationEpoch, Math.floor(Date.parse(expiresAt) / 1000));
    activated = true;
    await ports.intents.markSaved(candidateId, handoffId, artifactId, activationEpoch);
    return { artifactId, expiresAt };
  } catch (error) {
    if (!activated) {
      // An ambiguous put may have created a version. Keep the durable saving
      // intent if purge fails so cleanup can find the exact object later.
      await ports.vault.deleteSiteSession(candidateId, artifactId);
      await ports.intents.abortSave(candidateId, handoffId, artifactId);
    }
    throw error;
  } finally { plaintext.fill(0); }
}

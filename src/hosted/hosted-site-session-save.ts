import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CandidateVault } from "../cloud/candidate-vault.js";
import type { DynamoHostedSiteSessionRegistry } from "../cloud/aws-hosted-site-session-registry.js";
import type { DynamoSiteConnectIntents } from "../cloud/aws-site-connect-intent.js";
import { canonicalSiteHost, encodeHostedSiteSession, SITE_DRAFT_LIFETIME_MS,
  type SiteSessionDraft } from "../cloud/hosted-site-session.js";
import type { HostedHandoffState } from "../cloud/hosted-handoff-state.js";
import { officialJobKey } from "../cloud/durable-journal.js";
import { verifySiteCaptureProof, type SiteCaptureProof }
  from "../cloud/site-capture-attestation.js";

export type TrustedSiteBrowserCapture = SiteCaptureProof;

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
      siteHost: string, expectedTaskArn: string): Promise<TrustedSiteBrowserCapture | {
        siteCapture: TrustedSiteBrowserCapture; draftCheckpoint: HostedHandoffState;
      }>;
    /** Resolved from the trusted job/run binding by the account service. */
    expectedDraft?: Pick<HostedHandoffState, "runId" | "job" | "formUrl" | "resumeSha256">;
    /** Must return only after this exact sign-in owner is ECS STOPPED. */
    stopOwner(candidateId: string, ownerTaskArn: string): Promise<void>;
  }, clock: () => Date = () => new Date()): Promise<{ artifactId: string; expiresAt: string }> {
  const siteHost = canonicalSiteHost(siteHostInput);
  const now = clock();
  const nowEpoch = Math.floor(now.getTime() / 1000);
  await ports.assertCandidateActive(candidateId);
  const intent = await ports.intents.requireConsented(candidateId, handoffId, siteHost, nowEpoch);
  if (!intent.ownerTaskArn || !intent.capturePublicKey || !intent.captureNonce) {
    throw new Error("Site capture task is unavailable");
  }
  const prior = await ports.registry.read(candidateId, siteHost);
  if (prior && (prior.state !== "revoked" || !prior.purgeComplete)) {
    throw new Error("Site session is already active or being purged");
  }
  const result = await ports.capture(candidateId, handoffId, siteHost, intent.ownerTaskArn);
  const captured = "siteCapture" in result ? result.siteCapture : result;
  // Capture callbacks may retain and mutate their return value while the save
  // waits on account/intent checks. Verify and encrypt the same private copy.
  const browserState = structuredClone(captured.browserState);
  const capturedAt = captured.capturedAt;
  verifySiteCaptureProof({ taskArn: captured.taskArn, capturedAt,
    signature: captured.signature, browserState }, { candidateId, handoffId, siteHost,
    taskArn: intent.ownerTaskArn, publicKey: intent.capturePublicKey,
    nonce: intent.captureNonce }, clock());
  let draft: SiteSessionDraft | undefined;
  const expectedDraft = ports.expectedDraft;
  if ("draftCheckpoint" in result) {
    const checkpoint = structuredClone(result.draftCheckpoint);
    if (!expectedDraft || checkpoint.candidateId !== candidateId || checkpoint.capturedAt !== capturedAt
      || checkpoint.runId !== expectedDraft.runId || officialJobKey(checkpoint.job) !== officialJobKey(expectedDraft.job)
      || checkpoint.formUrl !== expectedDraft.formUrl || checkpoint.resumeSha256 !== expectedDraft.resumeSha256
      || !isDeepStrictEqual(checkpoint.browserState, browserState)
      || !checkpoint.formManifestHash || !checkpoint.textEdits?.length) {
      throw new Error("Captured draft does not match the approved application");
    }
    draft = { runId: checkpoint.runId, job: checkpoint.job, formUrl: checkpoint.formUrl,
      resumeSha256: checkpoint.resumeSha256, formManifestHash: checkpoint.formManifestHash,
      textEdits: checkpoint.textEdits, sourceTaskArn: intent.ownerTaskArn, sourceHandoffId: handoffId };
  } else if (expectedDraft) {
    throw new Error("Captured draft is unavailable");
  }
  await ports.assertCandidateActive(candidateId);
  const stillConsented = await ports.intents.requireConsented(candidateId, handoffId,
    siteHost, Math.floor(clock().getTime() / 1000));
  if (stillConsented.ownerTaskArn !== intent.ownerTaskArn
    || stillConsented.capturePublicKey !== intent.capturePublicKey
    || stillConsented.captureNonce !== intent.captureNonce) {
    throw new Error("Site capture binding changed");
  }
  const artifactId = randomUUID();
  const capturedEpoch = Date.parse(capturedAt);
  const expiresAt = new Date(capturedEpoch + (draft ? SITE_DRAFT_LIFETIME_MS : 30 * 86400 * 1000)).toISOString();
  const plaintext = encodeHostedSiteSession({ version: 1, candidateId, artifactId,
    siteHost, capturedAt, expiresAt,
    browserState, ...(draft ? { draft } : {}) }, { candidateId, artifactId, siteHost }, clock());
  try {
    await ports.intents.reserveSave(candidateId, handoffId, siteHost, artifactId, nowEpoch);
  } catch (error) { plaintext.fill(0); throw error; }
  let activated = false;
  let activationUncertain = false;
  try {
    await ports.vault.putSiteSession(candidateId, artifactId, plaintext);
    await ports.assertCandidateActive(candidateId);
    await ports.intents.requireSaving(candidateId, handoffId, siteHost,
      artifactId, intent.ownerTaskArn, intent.capturePublicKey,
      intent.captureNonce, Math.floor(clock().getTime() / 1000));
    const activationEpoch = Math.floor(clock().getTime() / 1000);
    try {
      if (!prior) await ports.registry.activateFirst(candidateId, siteHost, artifactId,
        activationEpoch, Math.floor(Date.parse(expiresAt) / 1000), handoffId);
      else await ports.registry.activateAfterPurge(candidateId, siteHost, prior.revision,
        artifactId, activationEpoch, Math.floor(Date.parse(expiresAt) / 1000), handoffId);
      activated = true;
    } catch (activationError) {
      // DynamoDB can commit a conditional write and lose its response. A
      // failed strong read must leave the encrypted object and saving intent
      // intact for reconciliation, rather than destroying an active session.
      activationUncertain = true;
      const current = await ports.registry.read(candidateId, siteHost);
      if (current?.artifactId === artifactId) {
        if (current.state !== "active" || current.revision !== (prior?.revision ?? 0) + 1) {
          throw new Error("Site session activation requires reconciliation", { cause: activationError });
        }
        activated = true;
      } else if (activationError instanceof Error
        && activationError.name === "ConditionalCheckFailedException") {
        // Only a definite Dynamo condition failure proves this write cannot
        // commit after the read. A transport timeout may still be in flight.
        activationUncertain = false;
        throw activationError;
      } else {
        throw new Error("Site session activation requires reconciliation", { cause: activationError });
      }
    }
    // Keep the saving intent on the due index until the sign-in browser is
    // confirmed stopped. An ambiguous stop is reconciled by a later sweep.
    await ports.stopOwner(candidateId, intent.ownerTaskArn);
    await ports.intents.markSaved(candidateId, handoffId, artifactId, siteHost,
      (prior?.revision ?? 0) + 1, activationEpoch);
    return { artifactId, expiresAt };
  } catch (error) {
    if (!activated && !activationUncertain) {
      // A strong read established that no registry row points to this object,
      // or activation was never attempted. Keep saving on a failed purge.
      await ports.vault.deleteSiteSession(candidateId, artifactId);
      await ports.intents.abortSave(candidateId, handoffId, artifactId);
    }
    throw error;
  } finally { plaintext.fill(0); }
}

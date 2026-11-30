import { sign, type KeyObject } from "node:crypto";
import type { BrowserContext } from "playwright";
import type { SiteConnectIntent } from "../cloud/aws-site-connect-intent.js";
import type { HostedHandoffState } from "../cloud/hosted-handoff-state.js";
import { siteCaptureMessage, verifySiteCaptureProof, type SiteCaptureProof }
  from "../cloud/site-capture-attestation.js";
import type { AgentBrowser, BrowserSnapshot } from "./actions.js";
import { captureHostedDraftCheckpoint } from "./hosted-draft-checkpoint.js";

type OwnerBinding = Pick<SiteConnectIntent, "candidateId" | "handoffId" | "siteHost"> & {
  ownerTaskArn: string;
  capturePublicKey: string;
  captureNonce: string;
};

/** Runs inside the private browser owner after the user confirms Save.
 * The relay must already have frozen user input. Read authorization is
 * authoritative and must include the account deletion fence. Baseline,
 * exact form URL, field approvals, and run binding come from the trusted
 * handoff, never a remote browser client's serialized DOM. */
export async function captureHostedSiteOwner(input: {
  owner: OwnerBinding;
  privateKey: KeyObject;
  requireConsentedOwner(): Promise<SiteConnectIntent>;
  assertAuthenticated(): Promise<void>;
  context: Pick<BrowserContext, "storageState">;
  browser: Pick<AgentBrowser, "currentUrl" | "snapshot">;
  draft: {
    baseline: BrowserSnapshot;
    approvedNames: readonly string[];
    expectedFormUrl: string;
    binding: Omit<Pick<HostedHandoffState, "candidateId" | "runId" | "job" | "resumeSha256">,
      "candidateId">;
  };
  clock?: () => Date;
}): Promise<{ siteCapture: SiteCaptureProof; draftCheckpoint: HostedHandoffState }> {
  const { owner, draft } = input;
  const now = input.clock ?? (() => new Date());
  async function checkConsent() {
    const intent = await input.requireConsentedOwner();
    if (intent.state !== "consented" || intent.expiresAtEpoch <= Math.floor(now().getTime() / 1000)
      || intent.candidateId !== owner.candidateId || intent.handoffId !== owner.handoffId
      || intent.siteHost !== owner.siteHost || intent.ownerTaskArn !== owner.ownerTaskArn
      || intent.capturePublicKey !== owner.capturePublicKey || intent.captureNonce !== owner.captureNonce) {
      throw new Error("Browser owner consent is unavailable");
    }
  }

  if (input.privateKey.type !== "private" || input.privateKey.asymmetricKeyType !== "ed25519"
    || new URL(draft.expectedFormUrl).origin !== `https://${owner.siteHost}`
    || draft.baseline.url !== draft.expectedFormUrl) {
    throw new Error("Browser owner capture binding is invalid");
  }

  await checkConsent();
  await input.assertAuthenticated();
  const edited = await input.browser.snapshot();
  const draftCheckpoint = await captureHostedDraftCheckpoint({
    context: input.context, baseline: draft.baseline, edited, approvedNames: draft.approvedNames,
    expectedFormUrl: draft.expectedFormUrl, binding: { ...draft.binding, candidateId: owner.candidateId },
    now: now(),
  });
  await checkConsent();
  await input.assertAuthenticated();
  if (input.browser.currentUrl() !== draft.expectedFormUrl) {
    throw new Error("Draft moved away from the authorized form");
  }

  const { browserState, capturedAt } = draftCheckpoint;
  const binding = { candidateId: owner.candidateId, handoffId: owner.handoffId, siteHost: owner.siteHost,
    taskArn: owner.ownerTaskArn, publicKey: owner.capturePublicKey, nonce: owner.captureNonce };
  const message = siteCaptureMessage({ ...binding, capturedAt, browserState });
  const siteCapture = { taskArn: owner.ownerTaskArn, capturedAt, browserState,
    signature: sign(null, message, input.privateKey).toString("base64url") };
  verifySiteCaptureProof(siteCapture, binding, now());
  return { siteCapture, draftCheckpoint };
}

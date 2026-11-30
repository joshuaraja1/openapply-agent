import type { ConnectionOptions } from "node:tls";
import type { AwsSiteBrowserTasks } from "../cloud/aws-site-browser-tasks.js";
import type { DynamoSiteConnectIntents } from "../cloud/aws-site-connect-intent.js";
import { createPrivateSiteBrowserClient } from "../cloud/private-site-browser-relay.js";
import { handleSiteBrowserRelayHttp, type SiteBrowserRelayScope } from "./site-browser-relay-http.js";
import type { VerifySubject } from "./checkout-http.js";

/** AWS gateway composition. Its task certificate lookup must consume only
 * trust records published by verified task bootstrap and scoped to the live
 * handoff. A public request never supplies a network location or certificate. */
export function createAwsSiteBrowserRelay(deps: {
  appOrigin: string;
  issuer: string;
  verifySubject: VerifySubject;
  intents: Pick<DynamoSiteConnectIntents, "read">;
  assertCandidateActive(candidateId: string): Promise<void>;
  tasks: Pick<AwsSiteBrowserTasks, "relayAddress">;
  tls: Pick<ConnectionOptions, "key" | "cert" | "ca">;
  serverName: string;
  port: number;
  sandbox?(candidateId: string, launch: boolean):
    Promise<"available" | "unavailable" | "stopping" | { handoffId: string; restored: boolean }>;
  saveFixture?(candidateId: string, handoffId: string,
    capture: (scope: SiteBrowserRelayScope) => Promise<string>):
      Promise<{ state: "stopping" } | { state: "restarting"; handoffId: string }>;
}) {
  async function readOwner(candidateId: string, handoffId: string) {
    await deps.assertCandidateActive(candidateId);
    return deps.intents.read(candidateId, handoffId);
  }
  const privateRelay = createPrivateSiteBrowserClient({
    tls: deps.tls, serverName: deps.serverName, port: deps.port,
    async resolvePeer(scope, purpose) {
      const [address, intent] = await Promise.all([
        deps.tasks.relayAddress(scope), readOwner(scope.candidateId, scope.handoffId),
      ]);
      const requiredState = purpose === "capture" ? "consented" : "pending";
      if (!intent || intent.state !== requiredState || intent.expiresAtEpoch <= Math.floor(Date.now() / 1000)
        || intent.candidateId !== scope.candidateId || intent.handoffId !== scope.handoffId
        || intent.ownerTaskArn !== scope.ownerTaskArn || intent.siteHost !== scope.siteHost
        || !intent.ownerRelayFingerprint || !intent.ownerRelayCertificate) {
        throw new Error("Private browser TLS binding is unavailable");
      }
      return { address, fingerprint: intent.ownerRelayFingerprint, certificate: intent.ownerRelayCertificate };
    },
  });
  const handle = (request: Request) => handleSiteBrowserRelayHttp(request, {
    appOrigin: deps.appOrigin, issuer: deps.issuer, verifySubject: deps.verifySubject,
    ports: { ...privateRelay, readOwner, ...(deps.sandbox ? { sandbox: deps.sandbox } : {}), ...(deps.saveFixture ? {
      saveFixture: (candidateId: string, handoffId: string) =>
        deps.saveFixture!(candidateId, handoffId, privateRelay.fixtureDraft),
    } : {}) },
  });
  // Trusted service port only. The public HTTP handler exposes no capture
  // operation or portable browser state.
  return Object.assign(handle, {
    async captureConsentedDraft(scope: SiteBrowserRelayScope, draft: Omit<
      Parameters<typeof privateRelay.capture>[1], "publicKey" | "nonce">) {
      const intent = await readOwner(scope.candidateId, scope.handoffId);
      if (!intent || intent.state !== "consented" || intent.ownerTaskArn !== scope.ownerTaskArn
        || intent.siteHost !== scope.siteHost || !intent.capturePublicKey || !intent.captureNonce) {
        throw new Error("Site capture consent is unavailable");
      }
      const capture = await privateRelay.capture(scope, { ...draft,
        publicKey: intent.capturePublicKey, nonce: intent.captureNonce });
      const current = await readOwner(scope.candidateId, scope.handoffId);
      if (!current || current.state !== "consented" || current.ownerTaskArn !== intent.ownerTaskArn
        || current.siteHost !== intent.siteHost || current.capturePublicKey !== intent.capturePublicKey
        || current.captureNonce !== intent.captureNonce
        || current.expiresAtEpoch <= Math.floor(Date.now() / 1000)) {
        throw new Error("Site capture consent changed");
      }
      return capture;
    },
  });
}

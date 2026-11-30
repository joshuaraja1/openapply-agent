import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createPrivateSiteBrowserServer } from "../cloud/private-site-browser-relay.js";
import { generateSiteBrowserCertificate } from "../cloud/site-browser-certificate.js";
import { createSiteBrowserOwnerRelay } from "./site-browser-owner-relay.js";

type OwnerOptions = Parameters<typeof createSiteBrowserOwnerRelay>[0];

/** The caller launches the browser inside the reviewed private network and
 * supplies task metadata verified at startup. The registration port must use
 * the task role against the AWS_IAM private bootstrap endpoint. */
export async function startPrivateSiteBrowserOwner(options: OwnerOptions & {
  port: number;
  expiresAtEpoch: number;
  brokerCertificate: string;
  brokerFingerprint: string;
  register(input: { candidateId: string; handoffId: string; certificate: string;
    capturePublicKey: string; captureNonce: string }): Promise<void>;
  closeBrowser(): Promise<void>;
  captureFixtureDraft?(): Promise<string>;
}) {
  const lifetime = options.expiresAtEpoch * 1000 - Date.now();
  if (!Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > 600_000
    || !Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) {
    throw new Error("Private browser owner configuration is invalid");
  }
  const owner = createSiteBrowserOwnerRelay(options);
  const { captureFixtureDraft } = options;
  const fixtureDraft = captureFixtureDraft && (async (scope: OwnerOptions["scope"]) => {
    const expected = options.scope;
    if (expected.siteHost !== "site-browser-fixture.example.test"
      || scope.siteHost !== expected.siteHost || scope.ownerTaskArn !== expected.ownerTaskArn
      || scope.candidateId !== expected.candidateId || scope.handoffId !== expected.handoffId) {
      throw new Error("Fictional draft is outside the task scope");
    }
    await options.requirePending(expected);
    await owner.freeze();
    await options.requirePending(expected);
    return captureFixtureDraft();
  });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const capturePublicKey = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const captureNonce = randomBytes(32).toString("hex");
  let server: ReturnType<typeof createPrivateSiteBrowserServer> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;

  function close() {
    if (closing) return closing;
    clearTimeout(deadline);
    closing = (async () => {
      const draining = owner.freeze();
      server?.close();
      server?.closeAllConnections();
      try { await options.closeBrowser(); }
      finally { await draining; }
    })();
    return closing;
  }

  try {
    const { key, cert } = await generateSiteBrowserCertificate();
    try {
      server = createPrivateSiteBrowserServer({
        tls: { key, cert, ca: options.brokerCertificate },
        brokerFingerprint: options.brokerFingerprint, owner: { ...owner, ...(fixtureDraft ? { fixtureDraft } : {}) },
      });
    } finally { key.fill(0); }
    const relay = server;
    await new Promise<void>((resolve, reject) => {
      relay.once("error", reject);
      relay.listen(options.port, "0.0.0.0", resolve);
    });
    const remaining = options.expiresAtEpoch * 1000 - Date.now();
    if (remaining <= 0) throw new Error("Private browser handoff expired");
    deadline = setTimeout(() => { void close().catch(() => {}); }, remaining);
    await options.register({ candidateId: options.scope.candidateId, handoffId: options.scope.handoffId,
      certificate: cert, capturePublicKey, captureNonce });
    if (closing) throw new Error("Private browser handoff expired");
    return { close, freeze: owner.freeze, capturePrivateKey: privateKey, capturePublicKey, captureNonce };
  } catch (error) {
    await close();
    throw error;
  }
}

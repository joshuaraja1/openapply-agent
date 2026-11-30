import { createHash, X509Certificate } from "node:crypto";
import { createBrowserServer, startFixtureSiteBrowser } from "../browser/site-browser-fixture-runtime.js";
import { ownerTaskMetadataUrl, verifyOwnerTaskMetadata } from "./owner-read-task-cli.js";
import { createSignedSiteBrowserBootstrap } from "./signed-site-browser-bootstrap-client.js";

export async function runSiteBrowserFixtureTask(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.OPENAPPLY_SITE_BROWSER_FIXTURE_ONLY !== "1" || env.OPENAPPLY_SUBMISSION_MODE !== "disabled"
    || env.OPENAPPLY_SITE_HOST !== "site-browser-fixture.example.test") {
    throw new Error("Private site browser fixture is disabled");
  }
  const required = (key: string) => {
    const value = env[key]?.trim();
    if (!value) throw new Error("Private site browser configuration is unavailable");
    return value;
  };
  const taskArn = await verifyOwnerTaskMetadata({ metadataTaskUrl: ownerTaskMetadataUrl(env),
    expectedClusterArn: required("OPENAPPLY_SITE_BROWSER_CLUSTER"),
    expectedTaskDefinitionArn: required("OPENAPPLY_SITE_BROWSER_DEFINITION") });
  const candidateId = required("OPENAPPLY_CANDIDATE_ID");
  const handoffId = required("OPENAPPLY_SITE_HANDOFF_ID");
  const expiresAtEpoch = Number(required("OPENAPPLY_SITE_HANDOFF_EXPIRES_EPOCH"));
  const send = createSignedSiteBrowserBootstrap({ privateBaseUrl: required("OPENAPPLY_SITE_BOOTSTRAP_URL"),
    endpointId: required("OPENAPPLY_SITE_BOOTSTRAP_VPCE"), region: required("AWS_REGION") });
  const brokerCertificate = new X509Certificate(Buffer.from(required("OPENAPPLY_SITE_BROKER_CERT_B64"),
    "base64")).toString();
  const saved = await send({ kind: "restore", candidateId, handoffId });
  const browser = await startFixtureSiteBrowser();
  try {
    if (saved !== undefined) {
      const answer = browser.page.locator('textarea[name="answer"]');
      if (await answer.inputValue() !== "") throw new Error("Fixture replacement form is not fresh");
      await answer.fill(saved);
      if (await answer.inputValue() !== saved) throw new Error("Fixture restore did not preserve the edit");
      process.stdout.write(`Fictional draft restored sha256:${createHash("sha256").update(saved).digest("hex")}\n`);
    }
    const relay = await createBrowserServer({ browser, tls: { brokerCertificate,
      brokerFingerprint: new X509Certificate(brokerCertificate).fingerprint256 },
      scope: { candidateId, handoffId, ownerTaskArn: taskArn, siteHost: env.OPENAPPLY_SITE_HOST },
      expiresAtEpoch, async register(input) { await send({ ...input, kind: "register" }); },
      async requirePending() { await send({ kind: "status", candidateId, handoffId }); },
    });
    process.stdout.write("Private site-browser fixture registered\n");
    await relay.closed;
  } finally { await browser.close(); }
}

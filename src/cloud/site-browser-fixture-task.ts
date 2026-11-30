import { X509Certificate } from "node:crypto";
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
  const browser = await startFixtureSiteBrowser();
  try {
    const relay = await createBrowserServer({ browser, tls: { brokerCertificate,
      brokerFingerprint: new X509Certificate(brokerCertificate).fingerprint256 },
      scope: { candidateId, handoffId, ownerTaskArn: taskArn, siteHost: env.OPENAPPLY_SITE_HOST },
      expiresAtEpoch, register: input => send({ ...input, kind: "register" }),
      requirePending: () => send({ kind: "status", candidateId, handoffId }),
    });
    process.stdout.write("Private site-browser fixture registered\n");
    await relay.closed;
  } finally { await browser.close(); }
}

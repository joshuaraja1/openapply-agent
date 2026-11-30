import { createPrivateKey, X509Certificate } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { ECSClient } from "@aws-sdk/client-ecs";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { z } from "zod";
import { AwsSiteBrowserFixtureDrafts, fixtureSiteHost } from "../cloud/aws-site-browser-fixture-drafts.js";
import { AwsSiteBrowserTasks } from "../cloud/aws-site-browser-tasks.js";
import { DynamoSiteConnectIntents, type SiteConnectIntent } from "../cloud/aws-site-connect-intent.js";
import { siteBrowserServerName } from "../cloud/site-browser-certificate.js";
import { handleHttpApiEvent, type HttpApiEvent } from "./aws-lambda-adapter.js";
import { DynamoOnboardingMarkers } from "./aws-onboarding-store.js";
import { createAwsSiteBrowserRelay } from "./aws-site-browser-relay.js";
import { createOidcSubjectVerifier } from "./checkout-http.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Private fixture relay configuration is incomplete");
  return value;
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const ecs = new ECSClient({});
const secrets = new SecretsManagerClient({});
const candidate = z.uuid();

async function runtime() {
  if (required("SITE_BROWSER_RELAY_FIXTURE_ONLY") !== "true") throw new Error("Private fixture relay is disabled");
  const appOrigin = required("APP_ORIGIN");
  const issuer = required("COGNITO_ISSUER");
  const verifier = createOidcSubjectVerifier({ issuer, jwksUrl: required("COGNITO_JWKS_URL"),
    audience: required("COGNITO_CLIENT_ID") });
  const configuredFixtureCandidate = candidate.parse(required("FIXTURE_CANDIDATE_ID"));
  const sandboxId = process.env.FIXTURE_SANDBOX_ID ? candidate.parse(process.env.FIXTURE_SANDBOX_ID) : undefined;
  const ledger = required("RUN_LEDGER_TABLE");
  const deletions = new DynamoOnboardingMarkers(db, ledger);
  const table = required("SITE_BROWSER_TABLE");
  const registry = new DynamoSiteConnectIntents(db, table, ledger);
  const drafts = new AwsSiteBrowserFixtureDrafts(db, table, ledger);
  async function assertCandidateActive(candidateId: string) {
    if (candidateId !== configuredFixtureCandidate || await deletions.isDeleted(candidateId)) {
      throw new Error("Candidate is unavailable");
    }
  }
  const tasks = new AwsSiteBrowserTasks(ecs, { clusterArn: required("SITE_BROWSER_CLUSTER"),
    taskDefinitionArn: required("SITE_BROWSER_DEFINITION"), privateSubnet: required("SITE_BROWSER_SUBNET"),
    securityGroup: required("SITE_BROWSER_SECURITY_GROUP") });
  const raw = await secrets.send(new GetSecretValueCommand({ SecretId: required("BROKER_TLS_SECRET_ARN") }));
  const tls = z.strictObject({ cert: z.string().max(4096), key: z.string().max(4096) })
    .parse(JSON.parse(raw.SecretString ?? ""));
  const cert = new X509Certificate(tls.cert);
  if (!cert.checkPrivateKey(createPrivateKey(tls.key))) throw new Error("Private fixture relay certificate mismatch");

  async function startReplacement(original: SiteConnectIntent, checkpoint: NonNullable<
    Awaited<ReturnType<AwsSiteBrowserFixtureDrafts["read"]>>>) {
    if (checkpoint.originalTask !== original.ownerTaskArn) throw new Error("Fictional checkpoint scope changed");
    if (await tasks.stop(original, checkpoint.originalTask) !== "stopped") return undefined;
    await assertCandidateActive(original.candidateId);
    const replacement = await registry.read(original.candidateId, checkpoint.replacementId);
    if (!replacement || replacement.siteHost !== fixtureSiteHost || replacement.state !== "pending"
      || replacement.expiresAtEpoch <= Math.floor(Date.now() / 1000)) throw new Error("Replacement unavailable");
    if (!replacement.ownerTaskArn) await tasks.launch(replacement);
    return replacement.handoffId;
  }

  return { appOrigin, handleRequest: createAwsSiteBrowserRelay({ appOrigin, issuer,
    verifySubject: verifier, tasks, tls, port: 9443, serverName: siteBrowserServerName,
    intents: { async read(candidateId, handoffId) {
      const row = await registry.read(candidateId, handoffId);
      return row?.siteHost === fixtureSiteHost ? row : null;
    } },
    assertCandidateActive,
    async sandbox(candidateId, launch) {
      if (!sandboxId || candidateId !== configuredFixtureCandidate) return "unavailable";
      await assertCandidateActive(candidateId);
      if (!launch) return "available";
      const original = await registry.beginSandbox(candidateId, sandboxId, fixtureSiteHost);
      if (original.state === "consented" && original.ownerTaskArn) {
        const checkpoint = await drafts.readForSave(candidateId, sandboxId, Math.floor(Date.now() / 1000));
        if (!checkpoint) throw new Error("Sandbox checkpoint missing");
        const handoffId = await startReplacement(original, checkpoint);
        return handoffId ? { handoffId, restored: true } : "stopping";
      }
      if (original.state !== "pending" || original.expiresAtEpoch <= Math.floor(Date.now() / 1000)) {
        throw new Error("Sandbox attempt expired");
      }
      await assertCandidateActive(candidateId);
      if (!original.ownerTaskArn) await tasks.launch(original);
      return { handoffId: sandboxId, restored: false };
    },
    async saveFixture(candidateId, handoffId, capture) {
      await assertCandidateActive(candidateId);
      if (sandboxId && handoffId !== sandboxId) throw new Error("Sandbox draft is outside the test");
      const original = await registry.read(candidateId, handoffId);
      if (!original || original.siteHost !== fixtureSiteHost || !original.ownerTaskArn) {
        throw new Error("Fictional handoff is unavailable");
      }
      const now = Math.floor(Date.now() / 1000);
      let checkpoint = await drafts.readForSave(candidateId, handoffId, now);
      if (!checkpoint) {
        const value = await capture({ candidateId, handoffId, siteHost: fixtureSiteHost,
          ownerTaskArn: original.ownerTaskArn });
        try { checkpoint = await drafts.save(original, value, now); }
        catch (error) {
          checkpoint = await drafts.readForSave(candidateId, handoffId, now);
          if (!checkpoint) throw error;
        }
      }
      const replacementId = await startReplacement(original, checkpoint);
      return replacementId ? { state: "restarting", handoffId: replacementId } : { state: "stopping" };
    },
  }), processReady: async () => ({ processed: 0, deferred: 0 }) };
}

let loaded: ReturnType<typeof runtime> | undefined;

export async function handler(event: HttpApiEvent) {
  try {
    loaded ??= runtime();
    const relay = await loaded;
    return await handleHttpApiEvent(event, relay, relay.appOrigin);
  } catch {
    loaded = undefined;
    return { statusCode: 503, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: true };
  }
}

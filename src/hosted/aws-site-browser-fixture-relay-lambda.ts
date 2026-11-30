import { createPrivateKey, X509Certificate } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { ECSClient } from "@aws-sdk/client-ecs";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { z } from "zod";
import { AwsSiteBrowserTasks } from "../cloud/aws-site-browser-tasks.js";
import { DynamoSiteConnectIntents } from "../cloud/aws-site-connect-intent.js";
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
const fixtureHost = "site-browser-fixture.example.test";

async function runtime() {
  if (required("SITE_BROWSER_RELAY_FIXTURE_ONLY") !== "true") throw new Error("Private fixture relay is disabled");
  const appOrigin = required("APP_ORIGIN");
  const issuer = required("COGNITO_ISSUER");
  const verifier = createOidcSubjectVerifier({ issuer, jwksUrl: required("COGNITO_JWKS_URL"),
    audience: required("COGNITO_CLIENT_ID") });
  const configuredFixtureCandidate = candidate.parse(required("FIXTURE_CANDIDATE_ID"));
  const ledger = required("RUN_LEDGER_TABLE");
  const deletions = new DynamoOnboardingMarkers(db, ledger);
  const registry = new DynamoSiteConnectIntents(db, required("SITE_BROWSER_TABLE"), ledger);
  const tasks = new AwsSiteBrowserTasks(ecs, { clusterArn: required("SITE_BROWSER_CLUSTER"),
    taskDefinitionArn: required("SITE_BROWSER_DEFINITION"), privateSubnet: required("SITE_BROWSER_SUBNET"),
    securityGroup: required("SITE_BROWSER_SECURITY_GROUP") });
  const raw = await secrets.send(new GetSecretValueCommand({ SecretId: required("BROKER_TLS_SECRET_ARN") }));
  const tls = z.strictObject({ cert: z.string().max(4096), key: z.string().max(4096) })
    .parse(JSON.parse(raw.SecretString ?? ""));
  const cert = new X509Certificate(tls.cert);
  if (!cert.checkPrivateKey(createPrivateKey(tls.key))) throw new Error("Private fixture relay certificate mismatch");

  return { appOrigin, handleRequest: createAwsSiteBrowserRelay({ appOrigin, issuer,
    verifySubject: verifier, tasks, tls, port: 9443, serverName: siteBrowserServerName,
    intents: { async read(candidateId, handoffId) {
      const row = await registry.read(candidateId, handoffId);
      return row?.siteHost === fixtureHost ? row : null;
    } },
    async assertCandidateActive(candidateId) {
      if (candidateId !== configuredFixtureCandidate || await deletions.isDeleted(candidateId)) {
        throw new Error("Candidate is unavailable");
      }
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

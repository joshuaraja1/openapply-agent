/** Disabled private material broker. Both API routes authenticate one ECS task
 * through API Gateway IAM and re-read the exact run before any data access. */
import { SecretsManagerClient, GetSecretValueCommand }
  from "@aws-sdk/client-secrets-manager";
import { createPublicKey } from "node:crypto";
import { z } from "zod";
import { createAwsOwnerMaterialBrokerReadPorts,
  type OwnerMaterialBrokerReadConfig } from "./aws-owner-material-broker-read.js";
import { createAwsOwnerMaterialBrokerDataPorts,
  handleAwsOwnerMaterialBrokerData, type OwnerMaterialBrokerDataPorts }
  from "./aws-owner-material-broker-data.js";
import { handleOwnerMaterialSign, type MaterialSigningConfig }
  from "./private-owner-material-authorization.js";

const arn = z.string().regex(/^arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:\d{12}:.+$/);
const privateVpce = z.string().regex(/^vpce-[a-f0-9]+$/);
const attester = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const allowedTable = z.literal("openapply-staging-run-ledger");
const requestPath = /^\/owner-material\/(sign|operation)\/([0-9a-f-]{36})\/([0-9a-f-]{36})$/;

export interface OwnerMaterialLambdaConfig extends OwnerMaterialBrokerReadConfig,
  MaterialSigningConfig {
  reviewerPublicKeys: ReadonlyMap<string, string>;
  secretsEndpointUrl: string;
}

function exactEndpointUrl(value: string | undefined, service: "kms" | "secretsmanager",
  region: string): string {
  const url = new URL(z.url().parse(value));
  if (url.protocol !== "https:" || url.username || url.password || url.port
    || url.pathname !== "/" || url.search || url.hash
    || !new RegExp(`^vpce-[a-z0-9-]+\\.${service}\\.${region}\\.vpce\\.amazonaws\\.com$`)
      .test(url.hostname)) {
    throw new Error(`Private ${service} endpoint is unavailable`);
  }
  return url.origin;
>>>>>>> c00be5d (Use explicit private broker KMS and secret endpoints)
}

export interface OwnerMaterialLambdaPorts extends OwnerMaterialBrokerDataPorts {
  readSigningSecret(arn: string): Promise<string>;
  close?(): void;
}

export interface OwnerMaterialLambdaEvent {
  resource?: unknown;
  path?: unknown;
  httpMethod?: unknown;
  body?: unknown;
  isBase64Encoded?: unknown;
  pathParameters?: Record<string, unknown> | null;
  headers?: Record<string, unknown> | null;
  multiValueHeaders?: Record<string, unknown> | null;
  requestContext?: { identity?: { userArn?: unknown; vpceId?: unknown } };
}

function denied() {
  return { statusCode: 403, body: "", headers: { "cache-control": "no-store",
    "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } };
}

/** Testable Lambda boundary. It cannot route arbitrary paths or issue a PEM
 * response. The sign handler returns one base64 Ed25519 signature only. */
export async function handleAwsOwnerMaterialBrokerLambda(event: OwnerMaterialLambdaEvent,
  config: OwnerMaterialLambdaConfig, ports: OwnerMaterialLambdaPorts,
  nowEpoch = Math.floor(Date.now() / 1_000)) {
  if (event.isBase64Encoded === true || event.httpMethod !== "POST"
    || typeof event.path !== "string" || typeof event.resource !== "string")
    return denied();
  const match = requestPath.exec(event.path.replace(/^\/staging(?=\/)/, ""));
  if (!match || event.resource !== `/owner-material/${match[1]}/{candidateId}/{runId}`
    || event.pathParameters?.candidateId !== match[2]
    || event.pathParameters?.runId !== match[3]) return denied();
  if (match[1] === "sign") {
    return handleOwnerMaterialSign(event, ports.db, config,
      ports.readSigningSecret, ports.hasActivePaidAccess, nowEpoch);
  }
  return handleAwsOwnerMaterialBrokerData(event, config, ports, nowEpoch);
}

/** Fail closed when the disabled template has no exact configuration. */
export function ownerMaterialLambdaConfig(env: NodeJS.ProcessEnv): OwnerMaterialLambdaConfig {
  if (env.OPENAPPLY_OWNER_MATERIAL_BROKER_ENABLED !== "1")
    throw new Error("Owner material broker is disabled");
  const publicPem = Buffer.from(env.OWNER_PUBLIC_KEY_PEM_BASE64 ?? "", "base64")
    .toString("utf8");
  let reviewerPublicKeys: Map<string, string>;
  try {
    const raw: unknown = JSON.parse(Buffer.from(env.REVIEWER_PUBLIC_KEYS_BASE64 ?? "",
      "base64").toString("utf8"));
    const parsed = z.record(attester, z.string().min(1)).parse(raw);
    reviewerPublicKeys = new Map(Object.entries(parsed));
    if (!reviewerPublicKeys.size || [...reviewerPublicKeys.values()].some(pem =>
      createPublicKey(pem).asymmetricKeyType !== "ed25519")) throw new Error();
  } catch { throw new Error("Reviewer public keys are unavailable"); }
  const region = z.string().regex(/^[a-z]{2}-[a-z]+-\d$/).parse(env.AWS_REGION);
  const config = {
    region,
    kmsEndpointUrl: exactEndpointUrl(env.BROKER_KMS_ENDPOINT_URL, "kms", region),
    secretsEndpointUrl: exactEndpointUrl(env.BROKER_SECRETS_ENDPOINT_URL,
      "secretsmanager", region),
    ledgerTable: allowedTable.parse(env.RUN_LEDGER_TABLE_NAME),
    entitlementTable: z.string().min(1).parse(env.ENTITLEMENT_TABLE_NAME),
    artifactBucket: z.string().min(3).parse(env.ARTIFACT_BUCKET_NAME),
    kmsKeyArn: arn.parse(env.ARTIFACT_KMS_KEY_ARN),
    taskRoleArn: arn.parse(env.MATERIAL_TASK_ROLE_ARN),
    taskDefinitionArn: arn.parse(env.MATERIAL_TASK_DEFINITION_ARN),
    clusterArn: arn.parse(env.MATERIAL_CLUSTER_ARN),
    privateVpceId: privateVpce.parse(env.PRIVATE_EXECUTE_API_VPCE_ID),
    signingSecretArn: arn.parse(env.SIGNING_SECRET_ARN),
    attestedBy: attester.parse(env.OWNER_ATTESTER_ID),
    ownerPublicKeyPem: publicPem,
  };
  if (createPublicKey(publicPem).asymmetricKeyType !== "ed25519")
    throw new Error("Owner material public key is unavailable");
  return { ...config, reviewerPublicKeys,
    reviewedTaskRoleArn: config.taskRoleArn,
    reviewedTaskDefinitionArn: config.taskDefinitionArn,
    reviewedClusterArn: config.clusterArn };
}

/** The packaged `index.handler` entry point. Never logs request bodies or
 * responses, which can contain job seeker data. */
export async function handler(event: OwnerMaterialLambdaEvent) {
  const config = ownerMaterialLambdaConfig(process.env);
  const base = createAwsOwnerMaterialBrokerReadPorts(config);
  const data = createAwsOwnerMaterialBrokerDataPorts(config, config.reviewerPublicKeys,
    new Map([[config.attestedBy, config.ownerPublicKeyPem]]),
    base.hasActivePaidAccess);
  const secrets = new SecretsManagerClient({ region: config.region,
    endpoint: config.secretsEndpointUrl });
  const ports: OwnerMaterialLambdaPorts = { ...data,
    readSigningSecret: async secretArn => {
      if (secretArn !== config.signingSecretArn)
        throw new Error("Owner signing identity unavailable");
      const result = await secrets.send(new GetSecretValueCommand({ SecretId: secretArn }));
      if (typeof result.SecretString !== "string"
        || Buffer.byteLength(result.SecretString, "utf8") > 16_384)
        throw new Error("Owner signing identity unavailable");
      return result.SecretString;
    },
  };
  try { return await handleAwsOwnerMaterialBrokerLambda(event, config, ports); }
  finally { data.close?.(); base.close(); secrets.destroy(); }
}

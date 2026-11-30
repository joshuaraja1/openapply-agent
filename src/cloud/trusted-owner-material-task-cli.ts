/** Disabled-by-default, one-run entry for the isolated provider-material owner.
 * No candidate data, signing key, URL, or artifact identifier is logged. */
import { createPrivateKey, createPublicKey } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { z } from "zod";
import { createAwsTrustedOwnerMaterialService,
  type AwsTrustedOwnerMaterialConfig } from "./aws-trusted-owner-material-service.js";
import { ownerTaskMetadataUrl, verifyOwnerTaskMetadata }
  from "./owner-read-task-cli.js";
import { validatePrivateGreenhouseReadConfig }
  from "./signed-private-greenhouse-read-client.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const definitionArnPattern = /^arn:(aws[a-z-]*):ecs:([a-z0-9-]+):(\d{12}):task-definition\/([A-Za-z0-9_-]+):(\d+)$/;
const clusterArnPattern = /^arn:(aws[a-z-]*):ecs:([a-z0-9-]+):(\d{12}):cluster\/[A-Za-z0-9_-]+$/;
const secretArnPattern = /^arn:(aws[a-z-]*):secretsmanager:([a-z0-9-]+):(\d{12}):secret:openapply\/staging\/owner-material\/[A-Za-z0-9_-]+-[A-Za-z0-9]{6}$/;
const kmsArnPattern = /^arn:(aws[a-z-]*):kms:([a-z0-9-]+):(\d{12}):key\/[a-f0-9-]{36}$/;
const arn = z.string().regex(definitionArnPattern);
const cluster = z.string().regex(clusterArnPattern);
const secretArn = z.string().regex(secretArnPattern);
const ownerId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error("Trusted owner material task configuration is unavailable");
  return value;
}

function canonicalBase64(value: string, maximum = 32_768): string {
  if (value.length > maximum || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
    throw new Error("Trusted owner key configuration is unavailable");
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.toString("base64") !== value)
    throw new Error("Trusted owner key configuration is unavailable");
  return bytes.toString("utf8");
}

function publicKeys(encoded: string): Map<string, string> {
  const raw: unknown = JSON.parse(canonicalBase64(encoded));
  const entries = z.record(ownerId, z.string().min(1).max(4_096)).parse(raw);
  if (Object.keys(entries).length < 1 || Object.keys(entries).length > 16)
    throw new Error("Trusted owner key allowlist is unavailable");
  const keys = new Map<string, string>();
  for (const [id, pem] of Object.entries(entries)) {
    if (createPublicKey(pem).asymmetricKeyType !== "ed25519")
      throw new Error("Trusted owner key allowlist is unavailable");
    keys.set(id, pem);
  }
  return keys;
}

export interface TrustedOwnerMaterialTaskEnvironment {
  candidateId: string;
  runId: string;
  leaseToken: string;
  signingSecretArn: string;
  metadataTaskUrl: string;
  expectedTaskDefinitionArn: string;
  expectedClusterArn: string;
  config: Omit<AwsTrustedOwnerMaterialConfig, "ownerPrivateKeyPem">;
}

export function trustedOwnerMaterialEnvironment(env: NodeJS.ProcessEnv):
  TrustedOwnerMaterialTaskEnvironment {
  if (env.OPENAPPLY_OWNER_TASK_MODE !== "greenhouse-material"
    || env.OPENAPPLY_OWNER_MATERIAL_ENABLED !== "1"
    || env.OPENAPPLY_SUBMISSION_MODE !== "disabled")
    throw new Error("Trusted owner material task is disabled");
  const region = required(env, "AWS_REGION");
  const taskDefinition = arn.parse(required(env, "OPENAPPLY_OWNER_TASK_DEFINITION_ARN"));
  const clusterArn = cluster.parse(required(env, "OPENAPPLY_OWNER_CLUSTER_ARN"));
  const signingSecretArn = secretArn.parse(required(env, "OPENAPPLY_OWNER_SIGNING_SECRET_ARN"));
  const kmsKeyArn = required(env, "OPENAPPLY_ARTIFACT_KMS_KEY_ARN");
  const taskParts = definitionArnPattern.exec(taskDefinition)!;
  const clusterParts = clusterArnPattern.exec(clusterArn)!;
  const secretParts = secretArnPattern.exec(signingSecretArn)!;
  const kmsParts = kmsArnPattern.exec(kmsKeyArn);
  if (taskParts[1] !== clusterParts[1] || taskParts[1] !== secretParts[1]
    || taskParts[2] !== region || clusterParts[2] !== region || secretParts[2] !== region
    || taskParts[3] !== clusterParts[3] || taskParts[3] !== secretParts[3]
    || !kmsParts || kmsParts[1] !== taskParts[1] || kmsParts[2] !== region
    || kmsParts[3] !== taskParts[3])
    throw new Error("Trusted owner task identity and secret scope differ");
  const attestedBy = ownerId.parse(required(env, "OPENAPPLY_OWNER_ATTESTER_ID"));
  const ownerPublicKeys = publicKeys(required(env, "OPENAPPLY_OWNER_PUBLIC_KEYS_BASE64"));
  const reviewerPublicKeys = publicKeys(required(env, "OPENAPPLY_REVIEWER_PUBLIC_KEYS_BASE64"));
  if (!ownerPublicKeys.has(attestedBy))
    throw new Error("Trusted owner signing identity is unavailable");
  const privateRead = {
    privateBaseUrl: required(env, "OPENAPPLY_PRIVATE_READ_BASE_URL"),
    endpointId: required(env, "OPENAPPLY_PRIVATE_READ_ENDPOINT_ID"), region,
  };
  validatePrivateGreenhouseReadConfig(privateRead);
  const ledgerTable = required(env, "OPENAPPLY_RUN_LEDGER_TABLE");
  const entitlementTable = required(env, "OPENAPPLY_ENTITLEMENT_TABLE");
  if (ledgerTable !== "openapply-staging-run-ledger"
    || entitlementTable === ledgerTable)
    throw new Error("Trusted owner material ledger is unavailable");
  const config: TrustedOwnerMaterialTaskEnvironment["config"] = {
    expectedScope: {
      candidateId: uuid.parse(required(env, "OPENAPPLY_CANDIDATE_ID")),
      runId: uuid.parse(required(env, "OPENAPPLY_RUN_ID")),
      leaseToken: uuid.parse(required(env, "OPENAPPLY_LEASE_TOKEN")),
    },
    region, ledgerTable, entitlementTable,
    artifactBucket: required(env, "OPENAPPLY_ARTIFACT_BUCKET"),
    kmsKeyArn,
    privateRoot: required(env, "OPENAPPLY_PRIVATE_WORK_ROOT"),
    tectonicBinary: required(env, "OPENAPPLY_TECTONIC_BIN"),
    tectonicCache: required(env, "OPENAPPLY_TECTONIC_CACHE"),
    attestedBy, ownerPublicKeys, reviewerPublicKeys, privateRead,
  };
  return { ...config.expectedScope, signingSecretArn,
    metadataTaskUrl: ownerTaskMetadataUrl(env),
    expectedTaskDefinitionArn: taskDefinition, expectedClusterArn: clusterArn,
    config };
}

export interface TrustedOwnerMaterialTaskPorts {
  metadataFetch?: typeof fetch;
  readSigningSecret?(arn: string, region: string): Promise<string>;
  issue?(config: AwsTrustedOwnerMaterialConfig,
    candidateId: string, runId: string): Promise<void>;
}

async function readSigningSecret(arn: string, region: string): Promise<string> {
  const client = new SecretsManagerClient({ region });
  try {
    const result = await client.send(new GetSecretValueCommand({ SecretId: arn }));
    if (result.SecretBinary) {
      const bytes = Buffer.from(result.SecretBinary);
      try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      finally { bytes.fill(0); }
    }
    if (result.SecretString) return result.SecretString;
    throw new Error("Trusted owner signing secret is unavailable");
  } finally { client.destroy(); }
}

/** Identity check precedes secret retrieval; the service checks the live
 * lease, permit, consent, paid access, and exact job again before issue. */
export async function runTrustedOwnerMaterialTask(
  env: NodeJS.ProcessEnv = process.env,
  ports: TrustedOwnerMaterialTaskPorts = {}): Promise<"issued"> {
  if ((ports.readSigningSecret || ports.issue || ports.metadataFetch)
    && process.env.NODE_ENV !== "test")
    throw new Error("Trusted owner test ports are unavailable");
  const input = trustedOwnerMaterialEnvironment(env);
  await verifyOwnerTaskMetadata({ config: input.config.privateRead!,
    scope: { candidateId: input.candidateId, runId: input.runId,
      leaseToken: input.leaseToken },
    expectedTaskDefinitionArn: input.expectedTaskDefinitionArn,
    expectedClusterArn: input.expectedClusterArn,
    metadataTaskUrl: input.metadataTaskUrl }, ports.metadataFetch);
  const ownerPrivateKeyPem = await (ports.readSigningSecret ?? readSigningSecret)(
    input.signingSecretArn, input.config.region);
  if (!ownerPrivateKeyPem || ownerPrivateKeyPem.length > 16_384)
    throw new Error("Trusted owner signing secret is unavailable");
  const privateKey = createPrivateKey(ownerPrivateKeyPem);
  const pinnedKey = input.config.ownerPublicKeys.get(input.config.attestedBy);
  if (privateKey.asymmetricKeyType !== "ed25519" || !pinnedKey
    || !createPublicKey(privateKey).export({ type: "spki", format: "der" })
      .equals(createPublicKey(pinnedKey).export({ type: "spki", format: "der" })))
    throw new Error("Trusted owner signing identity is unavailable");
  const config: AwsTrustedOwnerMaterialConfig = { ...input.config, ownerPrivateKeyPem };
  if (ports.issue) await ports.issue(config, input.candidateId, input.runId);
  else await createAwsTrustedOwnerMaterialService(config).issue(input.candidateId, input.runId);
  return "issued";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runTrustedOwnerMaterialTask().then(() => {
    process.stdout.write("Trusted owner materials issued\n");
  }).catch(() => {
    process.stderr.write("Trusted owner materials unavailable\n");
    process.exitCode = 1;
  });
}

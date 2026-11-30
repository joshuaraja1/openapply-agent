import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { DynamoOwnerReadLaunchStore, launchOwnerReadTask, stopOwnerReadTask,
  ownerReadTaskStatus,
  stopCandidateOwnerReadTasks, sweepOwnerReadSlot,
  type OwnerReadLaunchConfig } from "./owner-read-launcher.js";
import { DynamoOwnerReadLaunchAuthorization } from "./owner-read-launch-authorization.js";

const scopeEvent = z.strictObject({ action: z.enum(["launch", "stop", "status"]),
  candidateId: z.uuid(), runId: z.uuid(), leaseToken: z.uuid(),
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), leadId: z.uuid(),
  consentVersion: z.number().int().positive() });
const eventSchema = z.discriminatedUnion("action", [
  scopeEvent.extend({ action: z.literal("launch") }),
  scopeEvent.extend({ action: z.literal("stop") }),
  scopeEvent.extend({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("stop-candidate"), candidateId: z.uuid() }),
  z.strictObject({ action: z.literal("sweep") }),
]);

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error("Owner material launcher configuration unavailable");
  return value;
}

export function ownerMaterialLaunchConfigFromEnv(env: NodeJS.ProcessEnv): OwnerReadLaunchConfig {
  return { enabled: env.OWNER_MATERIAL_LAUNCH_ENABLED === "true",
    clusterArn: required(env, "OWNER_MATERIAL_CLUSTER_ARN"),
    taskDefinitionArn: required(env, "OWNER_MATERIAL_TASK_DEFINITION_ARN"),
    taskRoleArn: required(env, "OWNER_MATERIAL_TASK_ROLE_ARN"),
    browserTaskDefinitionArn: required(env, "REVIEWED_BROWSER_TASK_DEFINITION_ARN"),
    subnetId: required(env, "OWNER_MATERIAL_SUBNET_ID"),
    securityGroupId: required(env, "OWNER_MATERIAL_SECURITY_GROUP_ID"),
    privateReadBaseUrl: required(env, "OWNER_MATERIAL_PRIVATE_READ_BASE_URL"),
    privateEndpointId: required(env, "OWNER_MATERIAL_PRIVATE_READ_ENDPOINT_ID"),
    region: required(env, "AWS_REGION"), containerName: "owner-material",
    ledgerTable: "openapply-staging-run-ledger",
    material: {
      privateBrokerBaseUrl: required(env, "OWNER_MATERIAL_PRIVATE_BROKER_BASE_URL"),
      privateBrokerEndpointId: required(env, "OWNER_MATERIAL_PRIVATE_BROKER_ENDPOINT_ID"),
      signingSecretArn: required(env, "OWNER_MATERIAL_SIGNING_SECRET_ARN"),
      ownerAttesterId: required(env, "OWNER_MATERIAL_ATTESTER_ID"),
      ownerPublicKeysBase64: required(env, "OWNER_MATERIAL_PUBLIC_KEYS_BASE64"),
      reviewerPublicKeysBase64: required(env, "OWNER_MATERIAL_REVIEWER_PUBLIC_KEYS_BASE64"),
      entitlementTable: required(env, "ENTITLEMENT_TABLE_NAME"),
      artifactBucket: required(env, "OWNER_MATERIAL_ARTIFACT_BUCKET"),
      artifactKmsKeyArn: required(env, "OWNER_MATERIAL_ARTIFACT_KMS_KEY_ARN"),
    } };
}

/** Operator-only staging entry. Only the sweep has an EventBridge target.
 * A caller-controlled event cannot satisfy the trusted admission/permit/paid
 * checks or the conditional launch transaction by itself. */
export async function handler(event: unknown) {
  const request = eventSchema.parse(event);
  const config = ownerMaterialLaunchConfigFromEnv(process.env);
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region }));
  const ecs = new ECSClient({ region: config.region });
  const store = new DynamoOwnerReadLaunchStore(db, config.ledgerTable, "provider-material");
  try {
    if (request.action === "stop-candidate") return {
      outcome: await stopCandidateOwnerReadTasks(request.candidateId, config, { store, ecs }),
    };
    const reviewers = required(process.env, "OWNER_MATERIAL_REVIEWER_IDS").split(",");
    const authorization = new DynamoOwnerReadLaunchAuthorization(db, config,
      required(process.env, "ENTITLEMENT_TABLE_NAME"), reviewers);
    if (request.action === "sweep") return {
      outcome: await sweepOwnerReadSlot(config, { store, ecs,
        authorize: value => authorization.allows(value) }),
    };
    const scope = { candidateId: request.candidateId, runId: request.runId,
      leaseToken: request.leaseToken, jobKey: request.jobKey,
      leadId: request.leadId, consentVersion: request.consentVersion };
    if (request.action === "status") {
      return { outcome: await ownerReadTaskStatus(scope, store) };
    }
    if (request.action === "stop") return {
      outcome: await stopOwnerReadTask(scope, config, { store, ecs }),
    };
    if (!config.enabled) throw new Error("Owner material launch disabled");
    return { outcome: await launchOwnerReadTask(scope, config, { store, ecs,
      authorize: value => authorization.allows(value) }) };
  } finally { ecs.destroy(); db.destroy(); }
}

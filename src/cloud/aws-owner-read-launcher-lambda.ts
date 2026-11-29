import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { DynamoOwnerReadLaunchStore, launchOwnerReadTask, stopOwnerReadTask,
  stopCandidateOwnerReadTasks, sweepOwnerReadSlot,
  type OwnerReadLaunchConfig } from "./owner-read-launcher.js";
import { DynamoOwnerReadLaunchAuthorization } from "./owner-read-launch-authorization.js";

const scopeEvent = z.strictObject({ action: z.enum(["launch", "stop"]),
  candidateId: z.uuid(), runId: z.uuid(), leaseToken: z.uuid(),
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), leadId: z.uuid(),
  consentVersion: z.number().int().positive() });
const eventSchema = z.discriminatedUnion("action", [
  scopeEvent.extend({ action: z.literal("launch") }),
  scopeEvent.extend({ action: z.literal("stop") }),
  z.strictObject({ action: z.literal("stop-candidate"), candidateId: z.uuid() }),
  z.strictObject({ action: z.literal("sweep") }),
]);

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error("Owner read launcher configuration unavailable");
  return value;
}

export function ownerReadLaunchConfigFromEnv(env: NodeJS.ProcessEnv): OwnerReadLaunchConfig {
  return { enabled: env.OWNER_READ_LAUNCH_ENABLED === "true",
    clusterArn: required(env, "OWNER_READ_CLUSTER_ARN"),
    taskDefinitionArn: required(env, "OWNER_READ_TASK_DEFINITION_ARN"),
    taskRoleArn: required(env, "OWNER_READ_TASK_ROLE_ARN"),
    browserTaskDefinitionArn: required(env, "REVIEWED_BROWSER_TASK_DEFINITION_ARN"),
    subnetId: required(env, "OWNER_READ_SUBNET_ID"),
    securityGroupId: required(env, "OWNER_READ_SECURITY_GROUP_ID"),
    privateReadBaseUrl: required(env, "OWNER_READ_PRIVATE_API_BASE_URL"),
    privateEndpointId: required(env, "OWNER_READ_PRIVATE_API_ENDPOINT_ID"),
    region: required(env, "AWS_REGION"), containerName: "owner-read",
    ledgerTable: "openapply-staging-run-ledger" };
}

/** Operator-only staging entry. Only the sweep has an EventBridge target.
 * A caller-controlled event cannot satisfy the trusted admission/permit/paid
 * checks or the conditional launch transaction by itself. */
export async function handler(event: unknown) {
  const request = eventSchema.parse(event);
  const config = ownerReadLaunchConfigFromEnv(process.env);
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region }));
  const ecs = new ECSClient({ region: config.region });
  const store = new DynamoOwnerReadLaunchStore(db, config.ledgerTable);
  try {
    if (request.action === "stop-candidate") return {
      outcome: await stopCandidateOwnerReadTasks(request.candidateId, config, { store, ecs }),
    };
    const reviewers = required(process.env, "OWNER_READ_REVIEWER_IDS").split(",");
    const authorization = new DynamoOwnerReadLaunchAuthorization(db, config,
      required(process.env, "ENTITLEMENT_TABLE_NAME"), reviewers);
    if (request.action === "sweep") return {
      outcome: await sweepOwnerReadSlot(config, { store, ecs,
        authorize: value => authorization.allows(value) }),
    };
    const scope = { candidateId: request.candidateId, runId: request.runId,
      leaseToken: request.leaseToken, jobKey: request.jobKey,
      leadId: request.leadId, consentVersion: request.consentVersion };
    if (request.action === "stop") return {
      outcome: await stopOwnerReadTask(scope, config, { store, ecs }),
    };
    if (!config.enabled) throw new Error("Owner read launch disabled");
    return { outcome: await launchOwnerReadTask(scope, config, { store, ecs,
      authorize: value => authorization.allows(value) }) };
  } finally { ecs.destroy(); db.destroy(); }
}

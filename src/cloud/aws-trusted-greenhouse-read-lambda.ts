import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoTrustedGreenhouseReadBinding } from "./trusted-greenhouse-read.js";
import { handlePrivateGreenhouseRead, type PrivateReadEvent } from
  "./trusted-greenhouse-read-http.js";
import { fetchPinnedGreenhousePostingOnce } from "./trusted-greenhouse-read-transport.js";

/** This Lambda has one private AWS_IAM API route. Its network and function
 * resource policies must exclude direct browser-task Lambda invocation. */
export async function handler(event: PrivateReadEvent) {
  const ledger = process.env.RUN_LEDGER_TABLE_NAME;
  const entitlements = process.env.ENTITLEMENT_TABLE_NAME;
  const taskDefinitionArn = process.env.REVIEWED_TASK_DEFINITION_ARN;
  const taskRoleArn = process.env.REVIEWED_TASK_ROLE_ARN;
  const clusterArn = process.env.REVIEWED_CLUSTER_ARN;
  const vpceId = process.env.PRIVATE_EXECUTE_API_VPCE_ID;
  const reviewers = process.env.REVIEWED_OPERATOR_IDS?.split(",").map(value => value.trim())
    .filter(Boolean);
  const materialEnabled = process.env.MATERIAL_OWNER_READ_ENABLED === "1";
  const materialRoleArn = process.env.MATERIAL_TASK_ROLE_ARN;
  const materialDefinitionArn = process.env.MATERIAL_TASK_DEFINITION_ARN;
  const materialClusterArn = process.env.MATERIAL_CLUSTER_ARN;
  if (!ledger || !entitlements || !taskDefinitionArn || !taskRoleArn || !clusterArn || !vpceId
    || !reviewers?.length || (materialEnabled && (!materialRoleArn || !materialDefinitionArn
      || !materialClusterArn)))
    throw new Error("Private Greenhouse reader unavailable");
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const binding = new DynamoTrustedGreenhouseReadBinding(db, ledger, entitlements,
    taskDefinitionArn, taskRoleArn, reviewers, Date.now,
    materialEnabled ? { taskRoleArn: materialRoleArn!,
      taskDefinitionArn: materialDefinitionArn! } : undefined);
  return handlePrivateGreenhouseRead(event, db, { ledgerTable: ledger,
    reviewedTaskRoleArn: taskRoleArn, reviewedTaskDefinitionArn: taskDefinitionArn,
    reviewedClusterArn: clusterArn,
    privateVpceId: vpceId,
    ...(materialEnabled ? { materialTaskRoleArn: materialRoleArn!,
      materialTaskDefinitionArn: materialDefinitionArn!,
      materialClusterArn: materialClusterArn! } : {}) },
  binding.load.bind(binding), fetchPinnedGreenhousePostingOnce);
}

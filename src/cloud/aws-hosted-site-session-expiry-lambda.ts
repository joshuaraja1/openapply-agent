import { ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoHostedSiteSessionRegistry } from "./aws-hosted-site-session-registry.js";
import { S3ArtifactStore } from "./aws-artifact-store.js";
import { siteSessionObjectKey } from "./candidate-vault.js";
import { DynamoFargateLaunchStore } from "./fargate-launcher.js";
import { createFargateSiteSessionTaskStop } from "./hosted-site-session-lifecycle.js";
import { sweepExpiredHostedSiteSessions } from "./hosted-site-session-expiry-sweep.js";

/** A schedule is disabled in the staging template until its IAM, task-stop
 * behavior, and candidate deletion integration are reviewed. */
export async function handler() {
  const env = process.env;
  if (env.ENABLE_SITE_SESSION_EXPIRY_SWEEP !== "true"
    || env.SITE_SESSION_REGISTRY_TABLE !== "openapply-staging-site-sessions"
    || env.RUN_LEDGER_TABLE_NAME !== "openapply-staging-run-ledger"
    || !env.ECS_CLUSTER_ARN || !env.ARTIFACT_BUCKET) {
    throw new Error("Site session expiry sweep is disabled or unconfigured");
  }
  const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const ecs = new ECSClient({});
  const s3 = new S3Client({});
  try {
    const registry = new DynamoHostedSiteSessionRegistry(dynamo,
      env.SITE_SESSION_REGISTRY_TABLE);
    const store = new DynamoFargateLaunchStore(dynamo, env.RUN_LEDGER_TABLE_NAME);
    const objects = new S3ArtifactStore(s3, env.ARTIFACT_BUCKET);
    return await sweepExpiredHostedSiteSessions({ registry,
      tasks: createFargateSiteSessionTaskStop({ clusterArn: env.ECS_CLUSTER_ARN,
        ledgerTable: env.RUN_LEDGER_TABLE_NAME }, store, ecs),
      vault: { async deleteSiteSession(candidateId, artifactId) {
        await objects.purgeVersions(siteSessionObjectKey(candidateId, artifactId), true);
      } } });
  } finally {
    ecs.destroy();
    s3.destroy();
    dynamo.destroy();
  }
}

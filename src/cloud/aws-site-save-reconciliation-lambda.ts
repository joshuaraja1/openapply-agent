import { ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import { KmsDataKeys, S3ArtifactStore } from "./aws-artifact-store.js";
import { DynamoHostedSiteSessionRegistry } from "./aws-hosted-site-session-registry.js";
import { DynamoSiteConnectIntents } from "./aws-site-connect-intent.js";
import { CandidateVault } from "./candidate-vault.js";
import { siteSessionObjectKey } from "./candidate-vault.js";
import { DynamoFargateLaunchStore } from "./fargate-launcher.js";
import { sweepDueHostedSiteSaves } from "./hosted-site-save-reconciliation.js";
import { createFargateSiteSessionTaskStop } from "./hosted-site-session-lifecycle.js";
import { createSiteSignInOwnerStop } from "./site-sign-in-owner-stop.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());

/** No public route or caller-supplied candidate ID. The EventBridge schedule
 * stays disabled until the exact sign-in launcher and deletion drill exist. */
export async function handler() {
  const env = process.env;
  if (env.ENABLE_SITE_SAVE_RECONCILIATION !== "true"
    || env.SITE_SESSION_REGISTRY_TABLE !== "openapply-staging-site-sessions"
    || env.RUN_LEDGER_TABLE_NAME !== "openapply-staging-run-ledger"
    || !env.ARTIFACT_BUCKET || !env.CANDIDATE_KMS_KEY_ARN
    || !env.ECS_CLUSTER_ARN || !env.SITE_SIGN_IN_TASK_DEFINITION_ARN) {
    throw new Error("Site save reconciliation is disabled or unconfigured");
  }
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const ecs = new ECSClient({});
  const s3 = new S3Client({});
  const kms = new KMSClient({});
  try {
    const intents = new DynamoSiteConnectIntents(db, env.SITE_SESSION_REGISTRY_TABLE,
      env.RUN_LEDGER_TABLE_NAME);
    const registry = new DynamoHostedSiteSessionRegistry(db,
      env.SITE_SESSION_REGISTRY_TABLE, env.RUN_LEDGER_TABLE_NAME);
    const objects = new S3ArtifactStore(s3, env.ARTIFACT_BUCKET);
    const vault = new CandidateVault(new KmsDataKeys(kms,
      env.CANDIDATE_KMS_KEY_ARN), objects);
    const outcome = await sweepDueHostedSiteSaves({ intents, registry,
      vault: {
        readSiteSession: (candidateId, artifactId) => vault.readSiteSession(candidateId, artifactId),
        deleteSiteSession: async (candidateId, artifactId) => {
          await objects.purgeVersions(siteSessionObjectKey(candidateId, artifactId), true);
        },
      },
      stopOwner: createSiteSignInOwnerStop({ clusterArn: env.ECS_CLUSTER_ARN,
        taskDefinitionArn: env.SITE_SIGN_IN_TASK_DEFINITION_ARN }, ecs),
      stopBrowsers: createFargateSiteSessionTaskStop({ clusterArn: env.ECS_CLUSTER_ARN,
        ledgerTable: env.RUN_LEDGER_TABLE_NAME },
      new DynamoFargateLaunchStore(db, env.RUN_LEDGER_TABLE_NAME), ecs),
      candidateStatus: async candidateId => {
        const candidate = uuid.parse(candidateId);
        const result = await db.send(new GetCommand({ TableName: env.RUN_LEDGER_TABLE_NAME,
          Key: { pk: `CANDIDATE#${candidate}`, sk: "DELETED" }, ConsistentRead: true }));
        return result.Item ? "deleted" : "active";
      },
    });
    if (outcome.failed > 0) throw new Error(`Site save reconciliation has ${outcome.failed} failed rows`);
    return outcome;
  } finally {
    ecs.destroy(); s3.destroy(); kms.destroy(); db.destroy();
  }
}

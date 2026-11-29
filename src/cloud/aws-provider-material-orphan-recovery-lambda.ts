import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { S3ArtifactStore } from "./aws-artifact-store.js";
import { DynamoProviderOrphanQueue, DynamoProviderOrphanReconciler,
  recoverProviderOrphans } from "./provider-material-orphan-recovery.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export async function handler(event: unknown) {
  if (required("PROVIDER_RECOVERY_ENABLED") !== "true") {
    throw new Error("Provider recovery disabled");
  }
  const scheduled = typeof event === "object" && event !== null
    && (event as { source?: unknown }).source === "aws.events"
    && (event as { "detail-type"?: unknown })["detail-type"] === "Scheduled Event";
  if (!scheduled) throw new Error("Unsupported provider recovery event");
  const table = required("RUN_LEDGER_TABLE_NAME");
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const objects = new S3ArtifactStore(new S3Client({}),
    required("PRIVATE_ARTIFACT_BUCKET"));
  const nowEpoch = Math.floor(Date.now() / 1000);
  const result = await recoverProviderOrphans(new DynamoProviderOrphanQueue(db, table),
    new DynamoProviderOrphanReconciler(db, table, objects), nowEpoch);
  // Aggregate metrics only: no job seeker ID, hidden token, file key, or URL.
  console.log(JSON.stringify({
    _aws: { Timestamp: nowEpoch * 1000, CloudWatchMetrics: [{
      Namespace: "OpenApply/Staging", Dimensions: [[]], Metrics: [
        { Name: "ProviderOrphanDue", Unit: "Count" },
        { Name: "ProviderOrphanFailed", Unit: "Count" },
        { Name: "ProviderOrphanQuarantined", Unit: "Count" },
        { Name: "ProviderOrphanInvalid", Unit: "Count" },
        { Name: "ProviderOrphanHasMoreDue", Unit: "Count" },
      ],
    }] },
    ProviderOrphanDue: result.due, ProviderOrphanFailed: result.failed,
    ProviderOrphanQuarantined: result.quarantined,
    ProviderOrphanInvalid: result.invalid,
    ProviderOrphanHasMoreDue: result.hasMoreDue ? 1 : 0,
  }));
  return result;
}

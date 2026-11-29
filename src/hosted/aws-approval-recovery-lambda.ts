import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { questionApprovalObjectKey } from "../cloud/candidate-vault.js";
import { S3ArtifactStore } from "../cloud/aws-artifact-store.js";
import { approvalRecoveryMetricEvent, DynamoApprovalRecoveryQueue,
  recoverApprovalArtifacts } from "./approval-artifact-recovery.js";
import { DynamoQuestionApprovalStore } from "./aws-question-approval-store.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export async function handler(event: unknown) {
  if (required("APPROVAL_RECOVERY_ENABLED") !== "true") throw new Error("Approval recovery disabled");
  const scheduled = typeof event === "object" && event !== null
    && (event as { source?: unknown }).source === "aws.events"
    && (event as { "detail-type"?: unknown })["detail-type"] === "Scheduled Event";
  if (!scheduled) throw new Error("Unsupported approval recovery event");
  const table = required("RUN_LEDGER_TABLE_NAME");
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  // The recovery path only deletes question approval objects; it never reads
  // answers or writes an approval on behalf of a job seeker.
  const objects = new S3ArtifactStore(new S3Client({}), required("PRIVATE_ARTIFACT_BUCKET"));
  const vault = {
    putQuestionApproval: async () => { throw new Error("Recovery cannot create an approval"); },
    deleteQuestionApproval: async (candidateId: string, artifactId: string) => {
      await objects.purgeVersions(questionApprovalObjectKey(candidateId, artifactId), true);
    },
  };
  const nowEpoch = Math.floor(Date.now() / 1000);
  // Approval writes require current paid access, but this recovery identity
  // only reconciles orphaned ciphertext. Keep its narrower IAM role: if a
  // future code path attempts an approval, it fails before any paid-row read.
  const noPaidAccess = { loadStablePaidRows: async () => {
    throw new Error("Recovery cannot read paid access");
  } };
  const result = await recoverApprovalArtifacts(new DynamoApprovalRecoveryQueue(db, table),
    new DynamoQuestionApprovalStore(db, table, vault, noPaidAccess,
      "recovery-does-not-read-entitlements"), nowEpoch);
  console.log(JSON.stringify(approvalRecoveryMetricEvent(result, nowEpoch)));
  return result;
}

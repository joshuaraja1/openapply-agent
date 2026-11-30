import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { STSClient } from "@aws-sdk/client-sts";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoCandidatePlanStatus } from "../hosted/aws-plan-status.js";
import { DynamoHostedRunAdmission } from "./aws-enqueue-ports.js";
import { issueCandidateArtifactCredentials, storeEncryptedHandoff, storeEncryptedReceipt } from "./artifact-credential-broker.js";
import { DynamoArtifactGrantFence } from "./aws-artifact-grant-fence.js";
import { S3ArtifactStore } from "./aws-artifact-store.js";
import { executeRunStateRequest } from "./run-state-broker.js";
import { createOwnerMaterialLauncherClient } from "./aws-owner-material-launcher-client.js";
import { DynamoApplicationDispatchStore } from "./aws-durable-dispatch.js";

const env = process.env;
const required = ["ARTIFACT_SIGNING_SECRET_ARN", "DATA_ROLE_ARN", "ARTIFACT_BUCKET",
  "ARTIFACT_KMS_KEY_ARN", "RUN_LEDGER_TABLE_NAME", "ENTITLEMENT_TABLE_NAME"] as const;

/** Direct Lambda invocation is allowed only to the task role. The task also
 * presents a launcher-minted, per-run capability; no candidate ID is trusted
 * from the event body. Never log this event or returned STS credentials. */
export async function handler(event: unknown) {
  for (const key of required) if (!env[key]) throw new Error("Artifact broker is not configured");
  const token = (event as { capability?: unknown } | null)?.capability;
  const leaseToken = (event as { leaseToken?: unknown } | null)?.leaseToken;
  const kind = (event as { kind?: unknown } | null)?.kind;
  if (typeof token !== "string" || token.length > 800
    || (kind !== "run-state" && typeof leaseToken !== "string")) {
    throw new Error("Task capability unavailable");
  }
  const secrets = new SecretsManagerClient({});
  const result = await secrets.send(new GetSecretValueCommand({
    SecretId: env.ARTIFACT_SIGNING_SECRET_ARN!, }));
  if (!result.SecretString) throw new Error("Artifact broker signing key is unavailable");
  const secret = Buffer.from(result.SecretString, "base64");
  if (secret.toString("base64") !== result.SecretString) {
    throw new Error("Artifact broker signing key is malformed");
  }
  try {
    const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    const nowEpoch = Math.floor(Date.now() / 1000);
    const config = {
        dataRoleArn: env.DATA_ROLE_ARN!, artifactBucket: env.ARTIFACT_BUCKET!,
        kmsKeyArn: env.ARTIFACT_KMS_KEY_ARN!,
    };
    const admission = new DynamoHostedRunAdmission(dynamo, env.RUN_LEDGER_TABLE_NAME!);
    const grantFence = new DynamoArtifactGrantFence(dynamo, env.RUN_LEDGER_TABLE_NAME!);
    const billing = new DynamoCandidatePlanStatus(dynamo, env.ENTITLEMENT_TABLE_NAME!);
    const runStateConfig = { ledgerTable: env.RUN_LEDGER_TABLE_NAME!,
      entitlementTable: env.ENTITLEMENT_TABLE_NAME!,
      ...(env.ECS_REVIEWED_GREENHOUSE_TASK_DEFINITION_ARN
        ? { reviewedGreenhouseTaskArn: env.ECS_REVIEWED_GREENHOUSE_TASK_DEFINITION_ARN } : {}),
      ...(env.FARGATE_REVIEWED_OPERATOR_IDS
        ? { reviewedOperatorIds: env.FARGATE_REVIEWED_OPERATOR_IDS.split(",") } : {}) };
    if (kind === "run-state") {
      const ownerLambda = env.OWNER_MATERIAL_CONTINUATION_ENABLED === "true"
        && env.OWNER_MATERIAL_LAUNCHER_ARN ? new LambdaClient({}) : undefined;
      try {
        const ownerMaterial = ownerLambda
          ? createOwnerMaterialLauncherClient(ownerLambda,
            env.OWNER_MATERIAL_LAUNCHER_ARN!, env.ARTIFACT_KMS_KEY_ARN!) : undefined;
        return await executeRunStateRequest((event as { request?: unknown }).request,
          token, secret, nowEpoch, dynamo, runStateConfig,
          ownerMaterial ? { ownerMaterial } : {});
      } finally { ownerLambda?.destroy(); }
    }
    if (kind === "receipt-upload") {
      const artifactId = (event as { artifactId?: unknown }).artifactId;
      const encoded = (event as { bodyBase64?: unknown }).bodyBase64;
      if (typeof artifactId !== "string" || typeof encoded !== "string"
        || encoded.length > 2_200_000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
        throw new Error("Receipt envelope unavailable");
      }
      const body = Buffer.from(encoded, "base64");
      if (body.toString("base64") !== encoded) throw new Error("Receipt envelope unavailable");
      try {
        return await storeEncryptedReceipt(token, leaseToken as string, artifactId, body,
          secret, nowEpoch, config, { admission, grantFence, billing,
            clock: () => Math.floor(Date.now() / 1000),
            receipts: new S3ArtifactStore(new S3Client({}), env.ARTIFACT_BUCKET!) });
      } finally { body.fill(0); }
    }
    if (kind === "handoff-upload") {
      const artifactId = (event as { artifactId?: unknown }).artifactId;
      const sha256 = (event as { sha256?: unknown }).sha256;
      const encoded = (event as { bodyBase64?: unknown }).bodyBase64;
      if (typeof artifactId !== "string" || typeof sha256 !== "string"
        || typeof encoded !== "string" || encoded.length > 1_100_000
        || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
        throw new Error("Handoff envelope unavailable");
      }
      const body = Buffer.from(encoded, "base64");
      if (body.toString("base64") !== encoded) throw new Error("Handoff envelope unavailable");
      try {
        return await storeEncryptedHandoff(token, leaseToken as string, artifactId,
          sha256, body, secret, nowEpoch, config, { admission, grantFence, billing,
            clock: () => Math.floor(Date.now() / 1000),
            handoffs: new S3ArtifactStore(new S3Client({}), env.ARTIFACT_BUCKET!),
            dispatch: new DynamoApplicationDispatchStore(dynamo, env.RUN_LEDGER_TABLE_NAME!) });
      } finally { body.fill(0); }
    }
    if (kind !== "credentials") throw new Error("Unknown artifact broker request");
    const handoffPointer = (event as { handoffPointer?: unknown }).handoffPointer;
    if (handoffPointer !== undefined && (typeof handoffPointer !== "object"
      || handoffPointer === null || typeof (handoffPointer as { sourceRunId?: unknown }).sourceRunId !== "string"
      || typeof (handoffPointer as { artifactId?: unknown }).artifactId !== "string"
      || typeof (handoffPointer as { sha256?: unknown }).sha256 !== "string")) {
      throw new Error("Handoff pointer unavailable");
    }
    return await issueCandidateArtifactCredentials(token, leaseToken as string, secret,
      nowEpoch, config, { admission, grantFence, billing,
        clock: () => Math.floor(Date.now() / 1000), sts: new STSClient({}),
        handoffs: new DynamoApplicationDispatchStore(dynamo, env.RUN_LEDGER_TABLE_NAME!),
        reviewedTask: { async loadPointer(activeLease, checkedEpoch) {
          return await executeRunStateRequest({ operation: "loadReviewedRetryPointer",
            leaseToken: activeLease }, token, secret, checkedEpoch, dynamo,
            runStateConfig) as { sourceRunId: string; artifactId: string;
              sha256: string } | null;
        } } },
      handoffPointer as { sourceRunId: string; artifactId: string; sha256: string } | undefined);
  } finally { secret.fill(0); }
}

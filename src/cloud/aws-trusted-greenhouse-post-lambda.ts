import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { KmsDataKeys, S3ArtifactStore } from "./aws-artifact-store.js";
import { AwsTrustedPostEvidence } from "./aws-trusted-post-evidence.js";
import { CandidateVault } from "./candidate-vault.js";
import { parseGreenhouseFirstPartyConfirmation } from "./greenhouse-first-party-confirmation.js";
import { DynamoTrustedApprovedFormReader } from "./trusted-approved-form-reader.js";
import { DynamoTrustedEmployerBinding } from "./trusted-employer-binding.js";
import type { TrustedEmployerPostPorts } from "./trusted-employer-post.js";
import { sendGreenhousePostOnce, type TrustedTransport } from "./trusted-greenhouse-transport.js";
import { handlePrivateGreenhousePost, type PrivatePostEvent } from "./trusted-greenhouse-post-http.js";
import { DynamoTrustedOneSendClaim } from "./trusted-one-send-claim.js";

type TrustedPostServices = Pick<TrustedEmployerPostPorts,
  "loadAuthorizedBinding" | "loadApprovedFormManifest" | "claimOneSend"
  | "writeReceiptCreateOnly" | "attestCreateOnly" | "triggerVerifier">;

/** The only production composition of the private sender. No browser-owned
 * receipt or POST implementation is used by this Lambda. */
export function composeTrustedGreenhousePostPorts(services: TrustedPostServices,
  testTransport?: TrustedTransport): TrustedEmployerPostPorts {
  if (testTransport && process.env.NODE_ENV !== "test") {
    throw new Error("Synthetic employer transport is unavailable outside tests");
  }
  return {
    ...services,
    sendOnce: (url, body, contentType, cookie) =>
      sendGreenhousePostOnce(url, body, contentType, cookie, testTransport),
    parseExactConfirmation: parseGreenhouseFirstPartyConfirmation,
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Private Greenhouse sender missing ${name}`);
  return value;
}

/** A separate private AWS_IAM API owns this handler. Deploying the route alone
 * never enables an employer POST; the explicit send switch defaults off. */
export async function handler(event: PrivatePostEvent) {
  if (process.env.TRUSTED_POST_SEND_ENABLED !== "true") {
    return { statusCode: 503, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: false as const };
  }
  const ledgerTable = required("RUN_LEDGER_TABLE_NAME");
  const entitlementTable = required("ENTITLEMENT_TABLE_NAME");
  const attestationTable = required("EMPLOYER_ATTESTATION_TABLE_NAME");
  const artifactBucket = required("ARTIFACT_BUCKET_NAME");
  const kmsKeyArn = required("ARTIFACT_KMS_KEY_ARN");
  const verifierArn = required("TRUSTED_VERIFIER_FUNCTION_ARN");
  const taskRoleArn = required("REVIEWED_TASK_ROLE_ARN");
  const taskDefinitionArn = required("REVIEWED_TASK_DEFINITION_ARN");
  const clusterArn = required("REVIEWED_CLUSTER_ARN");
  const vpceId = required("PRIVATE_EXECUTE_API_VPCE_ID");
  const reviewers = required("REVIEWED_OPERATOR_IDS").split(",").map(value => value.trim())
    .filter(Boolean);
  if (!reviewers.length) throw new Error("Private Greenhouse sender has no reviewed operators");

  const dynamo = new DynamoDBClient({});
  const db = DynamoDBDocumentClient.from(dynamo);
  const kms = new KMSClient({});
  const s3 = new S3Client({});
  const lambda = new LambdaClient({});
  try {
    const vault = new CandidateVault(new KmsDataKeys(kms, kmsKeyArn),
      new S3ArtifactStore(s3, artifactBucket));
    const binding = new DynamoTrustedEmployerBinding(db, ledgerTable,
      entitlementTable, taskDefinitionArn, reviewers);
    const manifest = new DynamoTrustedApprovedFormReader(db, ledgerTable, vault);
    const claim = new DynamoTrustedOneSendClaim(db, ledgerTable, entitlementTable);
    const evidence = new AwsTrustedPostEvidence(db, ledgerTable, attestationTable,
      vault, lambda, verifierArn);
    return await handlePrivateGreenhousePost(event, db, {
      ledgerTable, reviewedTaskRoleArn: taskRoleArn,
      reviewedTaskDefinitionArn: taskDefinitionArn,
      reviewedClusterArn: clusterArn, privateVpceId: vpceId,
    }, composeTrustedGreenhousePostPorts({
      loadAuthorizedBinding: binding.loadAuthorizedBinding.bind(binding),
      loadApprovedFormManifest: manifest.loadApprovedFormManifest.bind(manifest),
      claimOneSend: claim.claimOneSend.bind(claim),
      writeReceiptCreateOnly: evidence.writeReceiptCreateOnly.bind(evidence),
      attestCreateOnly: evidence.attestCreateOnly.bind(evidence),
      triggerVerifier: evidence.triggerVerifier.bind(evidence),
    }));
  } finally {
    lambda.destroy();
    s3.destroy();
    kms.destroy();
    db.destroy();
  }
}

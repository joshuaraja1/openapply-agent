import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { CandidateVault } from "../cloud/candidate-vault.js";
import { KmsDataKeys, S3ArtifactStore } from "../cloud/aws-artifact-store.js";
import { DynamoHostedRunAdmission } from "../cloud/aws-enqueue-ports.js";
import { DynamoApplicationDispatchStore } from "../cloud/aws-durable-dispatch.js";
import { createOidcSubjectVerifier } from "./checkout-http.js";
import { requireHostedAccess } from "./entitlement.js";
import { DynamoCandidatePlanStatus } from "./aws-plan-status.js";
import { DynamoQuestionApprovalStore } from "./aws-question-approval-store.js";
import { DynamoQuestionPromptStore } from "./aws-question-prompt-store.js";
import { handleQuestionApprovalHttp } from "./question-approval-http.js";
import { handleHttpApiEvent, type HttpApiEvent } from "./aws-lambda-adapter.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function runtime() {
  if (required("QUESTION_APPROVAL_ENABLED") !== "true") throw new Error("Question approval disabled");
  const appOrigin = required("APP_ORIGIN");
  const origin = new URL(appOrigin);
  if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Invalid app origin");
  }
  const issuer = required("COGNITO_ISSUER");
  const verifySubject = createOidcSubjectVerifier({ issuer,
    audience: required("COGNITO_CLIENT_ID"), jwksUrl: required("COGNITO_JWKS_URL") });
  const reviewer = required("QUESTION_REVIEWER_ARN");
  const publicKeyBase64 = required("QUESTION_REVIEWER_PUBLIC_KEY_PEM_BASE64");
  const bytes = Buffer.from(publicKeyBase64, "base64");
  if (bytes.byteLength < 60 || bytes.byteLength > 2048
    || bytes.toString("base64") !== publicKeyBase64) throw new Error("Invalid reviewer public key");
  const publicKey = bytes.toString("utf8");
  bytes.fill(0);
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const table = required("RUN_LEDGER_TABLE_NAME");
  const entitlementTable = required("ENTITLEMENT_TABLE_NAME");
  const plans = new DynamoCandidatePlanStatus(db, entitlementTable);
  const promptStore = new DynamoQuestionPromptStore(db, table,
    new Map([[reviewer, publicKey]]), plans, entitlementTable);
  const vault = new CandidateVault(new KmsDataKeys(new KMSClient({}),
    required("CANDIDATE_KMS_KEY_ARN")),
  new S3ArtifactStore(new S3Client({}), required("PRIVATE_ARTIFACT_BUCKET")));
  const approvals = new DynamoQuestionApprovalStore(db, table, vault, plans, entitlementTable);
  const admission = new DynamoHostedRunAdmission(db, table);
  const dispatch = new DynamoApplicationDispatchStore(db, table);
  return { handleRequest: (request: Request) => handleQuestionApprovalHttp(request, {
    appOrigin, issuer, verifySubject,
    listPromptIds: (candidateId, runId) => promptStore.listPromptIds(candidateId, runId),
    hasReviewableRun: async (candidateId, runId, subjectId) => {
      try {
        const run = await admission.loadPreviewRun(candidateId, runId);
        return run.subjectId === subjectId && await admission.hasCurrentConsent(candidateId, runId)
          && !!await dispatch.readNeedsHumanPointer(candidateId, runId);
      } catch { return false; }
    },
    ports: {
      loadTrustedPrompt: (candidateId, runId, promptId) =>
        promptStore.loadTrustedPrompt(candidateId, runId, promptId),
      // The prompt reader checks the exact consent version and the approval
      // transaction checks it again; this fast check also catches deletion.
      hasCurrentConsent: (candidateId, runId, version) => version > 0
        ? admission.hasCurrentConsent(candidateId, runId) : Promise.resolve(false),
      hasCurrentAccess: async subjectId => {
        try {
          const stable = await plans.loadStablePaidRows(subjectId);
          if (!stable) return false;
          const paid = requireHostedAccess(subjectId, stable.rows
            .filter(row => row.record.kind !== "free-grant").map(row => row.record));
          if (paid.kind === "free-grant") return false;
          return true;
        } catch { return false; }
      },
      createApproval: (record, answer) => approvals.createApproval(record, answer),
      revokeApproval: (candidateId, runId, promptId) =>
        approvals.revokeApproval(candidateId, runId, promptId),
    },
  }), processReady: async () => ({ processed: 0, deferred: 0 }) };
}

let cached: ReturnType<typeof runtime> | undefined;
/** Separate role: no Stripe secret, browser task, or employer POST grant. */
export async function handler(event: HttpApiEvent) {
  if (process.env.QUESTION_APPROVAL_ENABLED !== "true"
    || event.rawPath !== "/api/applications/question-approvals") {
    return { statusCode: 404, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: true as const };
  }
  try {
    cached ??= runtime();
    return await handleHttpApiEvent(event, cached, required("APP_ORIGIN"));
  } catch {
    return { statusCode: 503, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: true as const };
  }
}

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { STSClient } from "@aws-sdk/client-sts";
import { ECSClient } from "@aws-sdk/client-ecs";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { candidateIdForSubject } from "../cloud/hosted-run-creator.js";
import { CandidateVault } from "../cloud/candidate-vault.js";
import { KmsDataKeys, S3ArtifactStore } from "../cloud/aws-artifact-store.js";
import { DynamoOnboardingMarkers } from "./aws-onboarding-store.js";
import { DynamoCandidateDeletionStore } from "./aws-candidate-deletion-store.js";
import { AssumeRoleCandidatePurger } from "./aws-candidate-purger.js";
import { DynamoCandidatePlanStatus } from "./aws-plan-status.js";
import { handleCandidateOnboardingHttp } from "./candidate-onboarding-http.js";
import { handleCandidateDeletionHttp } from "./candidate-deletion-http.js";
import { retryCandidateDeletions } from "./candidate-deletion.js";
import { DynamoFargateLaunchStore, stopCandidateFargateTask } from "../cloud/fargate-launcher.js";
import { stopCandidateOwnerTasksViaLambdas } from "./owner-read-deletion-stop.js";
import { createOidcSubjectVerifier } from "./checkout-http.js";
import { handleHttpApiEvent, type HttpApiEvent } from "./aws-lambda-adapter.js";
import { AwsJobDiscoveryPorts } from "./aws-job-discovery-ports.js";
import { handleJobDiscoveryHttp } from "./job-discovery.js";
import { DynamoProfileHistoryStore } from "./aws-profile-history-store.js";
import { handleProfileHistoryHttp } from "./profile-history-http.js";
import { KmsProfileCursorCodec } from "./profile-history-cursor.js";
import { handleSavedJobsHttp } from "./saved-jobs.js";
import { AwsSavedJobsStore } from "./aws-saved-jobs-store.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function runtime() {
  if (required("ONBOARDING_ENABLED") !== "true") throw new Error("Onboarding disabled");
  const appOrigin = required("APP_ORIGIN");
  const origin = new URL(appOrigin);
  if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Invalid app origin");
  }
  const issuer = required("COGNITO_ISSUER");
  const verifySubject = createOidcSubjectVerifier({ issuer,
    audience: required("COGNITO_CLIENT_ID"), jwksUrl: required("COGNITO_JWKS_URL") });
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const vault = new CandidateVault(new KmsDataKeys(new KMSClient({}), required("CANDIDATE_KMS_KEY_ARN")),
    new S3ArtifactStore(new S3Client({}), required("PRIVATE_ARTIFACT_BUCKET")));
  const markers = new DynamoOnboardingMarkers(db, required("RUN_LEDGER_TABLE_NAME"));
  const deletion = new DynamoCandidateDeletionStore(db, required("RUN_LEDGER_TABLE_NAME"),
    process.env.CANDIDATE_DELETION_ENABLED === "true"
      ? required("EMPLOYER_ATTESTATION_TABLE_NAME") : undefined);
  const plans = new DynamoCandidatePlanStatus(db, required("ENTITLEMENT_TABLE_NAME"));
  const candidateId = (subject: string) => candidateIdForSubject(issuer, subject);
  const deletionVault = process.env.CANDIDATE_DELETION_ENABLED === "true"
    ? new AssumeRoleCandidatePurger(new STSClient({}), required("CANDIDATE_PURGE_ROLE_ARN"),
      required("PRIVATE_ARTIFACT_BUCKET")) : vault;
  const stopCandidateTasks = process.env.FARGATE_DELETION_STOP_ENABLED === "true"
    ? (candidate: string) => stopCandidateFargateTask(candidate,
      { clusterArn: required("ECS_CLUSTER_ARN"), ledgerTable: required("RUN_LEDGER_TABLE_NAME") },
      { store: new DynamoFargateLaunchStore(db, required("RUN_LEDGER_TABLE_NAME")),
        ecs: new ECSClient({}) })
    : undefined;
  const ownerLaunchers = [
    ...(process.env.OWNER_READ_DELETION_STOP_ENABLED === "true"
      ? [required("OWNER_READ_LAUNCHER_ARN")] : []),
    ...(process.env.OWNER_MATERIAL_DELETION_STOP_ENABLED === "true"
      ? [required("OWNER_MATERIAL_LAUNCHER_ARN")] : []),
  ];
  const stopCandidateOwnerTasks = ownerLaunchers.length
    ? (candidate: string) => stopCandidateOwnerTasksViaLambdas(candidate,
      ownerLaunchers, new LambdaClient({})) : undefined;
  const deletionDeps = { appOrigin, verifySubject, store: deletion, vault: deletionVault,
    candidateIdForSubject: candidateId,
    ...(stopCandidateTasks ? { stopCandidateTasks } : {}),
    ...(stopCandidateOwnerTasks ? { stopCandidateOwnerTasks } : {}) };
  const savedJobsStore = process.env.SAVED_JOBS_ENABLED === "true"
    ? new AwsSavedJobsStore(db, required("RUN_LEDGER_TABLE_NAME")) : undefined;
  const jobDiscovery = process.env.JOB_DISCOVERY_ENABLED === "true"
    ? { appOrigin, issuer, verifySubject,
      candidateIdForSubject, ports: new AwsJobDiscoveryPorts(db, vault,
        required("RUN_LEDGER_TABLE_NAME"), required("OFFICIAL_SOURCES_JSON")),
      ...(savedJobsStore ? { dismissedLeadIds: (candidate: string, subject: string,
        leadIds: string[]) => savedJobsStore.dismissedLeadIds(candidate, subject, leadIds) } : {}) }
    : undefined;
  const savedJobs = savedJobsStore && jobDiscovery
    ? { appOrigin, issuer, verifySubject, discovery: jobDiscovery.ports,
      store: savedJobsStore }
    : undefined;
  const profileHistory = process.env.PROFILE_HISTORY_ENABLED === "true"
    ? new DynamoProfileHistoryStore(db, required("RUN_LEDGER_TABLE_NAME"),
      new KmsProfileCursorCodec(new KMSClient({}), required("CANDIDATE_KMS_KEY_ARN"))) : undefined;
  return { handleRequest: async (request: Request) => ["/api/candidates/delete",
    "/api/candidates/deletion-status"].includes(new URL(request.url).pathname)
    ? process.env.CANDIDATE_DELETION_ENABLED === "true"
      ? handleCandidateDeletionHttp(request, deletionDeps)
      : new Response("", { status: 404, headers: { "cache-control": "no-store" } })
    : new URL(request.url).pathname === "/api/jobs/matches"
      ? jobDiscovery ? handleJobDiscoveryHttp(request, jobDiscovery)
        : new Response("", { status: 404, headers: { "cache-control": "no-store" } })
    : new URL(request.url).pathname === "/api/candidates/profiles"
      ? profileHistory ? handleProfileHistoryHttp(request, { appOrigin, verifySubject,
        candidateIdForSubject: candidateId,
        list: (candidate: string, subject: string, cursor?: string) =>
          profileHistory.list(candidate, subject, cursor) })
        : new Response("", { status: 404, headers: { "cache-control": "no-store" } })
    : ["/api/jobs/saved", "/api/jobs/choice"].includes(new URL(request.url).pathname)
      ? savedJobs ? handleSavedJobsHttp(request, savedJobs)
        : new Response("", { status: 404, headers: { "cache-control": "no-store" } })
    : handleCandidateOnboardingHttp(request, {
    appOrigin, verifySubject, vault, markers,
    loadEntitlements: (subject: string) => plans.loadEntitlements(subject),
    candidateIdForSubject: candidateId,
  }), processReady: async () => ({ processed: 0, deferred: 0 }),
    retryDeletions: () => retryCandidateDeletions(deletionDeps) };
}

/** Only the dedicated EventBridge rule can invoke this entry point. */
export async function retryHandler(event: { source?: string; "detail-type"?: string }) {
  if (process.env.CANDIDATE_DELETION_ENABLED !== "true"
    || event.source !== "aws.events" || event["detail-type"] !== "Scheduled Event") {
    throw new Error("Deletion retry is disabled or event is invalid");
  }
  cached ??= runtime();
  const result = await cached.retryDeletions();
  if (result.malformed) console.error(`Deletion retry deferred ${result.malformed} invalid index rows`);
  return result;
}

let cached: ReturnType<typeof runtime> | undefined;
/** Dedicated IAM role; no Stripe secrets, queue send, or browser execution. */
export async function handler(event: HttpApiEvent) {
  try {
    cached ??= runtime();
    return await handleHttpApiEvent(event, cached, required("APP_ORIGIN"));
  } catch {
    return { statusCode: 503, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: true as const };
  }
}

/** Dedicated API integration; cannot serve onboarding or plan requests. */
export async function deletionHandler(event: HttpApiEvent) {
  if (process.env.CANDIDATE_DELETION_ENABLED !== "true"
    || !["/api/candidates/delete", "/api/candidates/deletion-status"].includes(event.rawPath)) {
    return { statusCode: 404, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: true as const };
  }
  return handler(event);
}

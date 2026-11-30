import { randomUUID } from "node:crypto";
import { z } from "zod";
import { handleDispatchControl } from "./dispatch-control-http.js";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoTrustedRunCreator } from "../cloud/aws-run-creator-ports.js";
import { DynamoBillingStore } from "./stripe-billing-store.js";
import { createOidcSubjectVerifier } from "./checkout-http.js";
import { handleApplicationRunHttp } from "./application-run-http.js";
import { handleReviewedRetryHttp } from "./reviewed-retry-http.js";
import { handlePreIntentCrashRecoveryHttp } from "./preintent-crash-recovery-http.js";
import { DynamoHostedRunAdmission } from "../cloud/aws-enqueue-ports.js";
import { DynamoApplicationDispatchStore } from "../cloud/aws-durable-dispatch.js";
import { DynamoFargateLaunchStore } from "../cloud/fargate-launcher.js";
import { DurableApplicationJournal } from "../cloud/durable-journal.js";
import { verifyTaskTimeOfficialLead } from "../cloud/task-time-official-lead.js";
import { officialJobKey } from "../cloud/durable-journal.js";
import { officialSourceForLead } from "../browser/verify-official.js";
import { handleApplicationHandoffsHttp } from "./application-handoffs-http.js";
import { handleApplicationBoardHttp } from "./application-board-http.js";
import { DynamoApplicationBoardStore } from "./aws-application-board-store.js";
import type { OfficialLeadRow } from "../cloud/official-lead-sync.js";
import { handleHttpApiEvent, type HttpApiEvent } from "./aws-lambda-adapter.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

function runtime() {
  if (required("RUN_CREATION_ENABLED") !== "true") throw new Error("Run creation disabled");
  const appOrigin = required("APP_ORIGIN");
  const origin = new URL(appOrigin);
  if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Invalid app origin");
  }
  const issuer = required("COGNITO_ISSUER");
  const verifySubject = createOidcSubjectVerifier({ issuer,
    audience: required("COGNITO_CLIENT_ID"), jwksUrl: required("COGNITO_JWKS_URL") });
  const billing = new DynamoBillingStore(db, required("BILLING_TABLE_NAME"),
    required("ENTITLEMENT_TABLE_NAME"));
  const runCreator = new DynamoTrustedRunCreator(db, s3,
    required("RUN_LEDGER_TABLE_NAME"), required("PRIVATE_ARTIFACT_BUCKET"));
  const ledgerTable = required("RUN_LEDGER_TABLE_NAME");
  const admission = new DynamoHostedRunAdmission(db, ledgerTable);
  const dispatch = new DynamoApplicationDispatchStore(db, ledgerTable);
  const launcher = new DynamoFargateLaunchStore(db, ledgerTable);
  const journal = new DurableApplicationJournal(db, ledgerTable);
  const boardStore = new DynamoApplicationBoardStore(db, ledgerTable);
  const createRun = (request: Request) => handleApplicationRunHttp(request, {
    appOrigin, issuer, verifySubject, ports: { billing,
      loadLead: (id: string) => runCreator.loadLead(id),
      loadProfile: (candidate: string, artifact: string) => runCreator.loadProfile(candidate, artifact),
      profileObjectExists: (candidate: string, artifact: string) => runCreator.profileObjectExists(candidate, artifact),
      createOrGet: (record: Parameters<typeof runCreator.createOrGet>[0],
        lead: Parameters<typeof runCreator.createOrGet>[1], now: number) => runCreator.createOrGet(record, lead, now),
    },
  });
  const retry = (request: Request) => handleReviewedRetryHttp(request, {
    appOrigin, issuer, verifySubject, ports: { billing,
      loadBlockedRun: (candidateId, runId) => admission.loadPreviewRun(candidateId, runId),
      readNeedsHumanPointer: (candidateId, runId) => dispatch.readNeedsHumanPointer(candidateId, runId),
      readSubmission: (candidateId, job) => journal.readSubmission(candidateId, job),
      hasCurrentConsent: (candidateId, runId) => admission.hasCurrentConsent(candidateId, runId),
      hasActiveTask: async candidateId => (await launcher.listCandidateTasks(candidateId))
        .some(row => row.state !== "stopped"),
      verifyLiveLead: async (leadId, job, now) => {
        const row = (await db.send(new GetCommand({ TableName: ledgerTable,
          Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" }, ConsistentRead: true }))).Item;
        if (!row) throw new Error("Official job changed");
        return verifyTaskTimeOfficialLead(row as OfficialLeadRow, job, now);
      },
      loadProfile: (candidateId, artifactId) => runCreator.loadProfile(candidateId, artifactId),
      profileObjectExists: (candidateId, artifactId) => runCreator.profileObjectExists(candidateId, artifactId),
      createOrGet: (record, lead, now, reviewedFrom) => runCreator.createOrGet(record, lead, now, reviewedFrom),
    },
  });
  const recovery = (request: Request) => handlePreIntentCrashRecoveryHttp(request, {
    appOrigin, issuer, verifySubject, ports: { billing,
      loadCrashedRun: (candidateId, runId) => runCreator.loadCrashedRun(candidateId, runId),
      readSubmission: (candidateId, job) => journal.readSubmission(candidateId, job),
      verifyLiveLead: async (leadId, job, now) => {
        const row = (await db.send(new GetCommand({ TableName: ledgerTable,
          Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" }, ConsistentRead: true }))).Item;
        if (!row) throw new Error("Official job changed");
        return verifyTaskTimeOfficialLead(row as OfficialLeadRow, job, now);
      },
      loadProfile: (candidateId, artifactId) => runCreator.loadProfile(candidateId, artifactId),
      profileObjectExists: (candidateId, artifactId) => runCreator.profileObjectExists(candidateId, artifactId),
      createOrGet: (record, lead, now, crashFrom) => runCreator.createOrGet(record,
        lead, now, undefined, crashFrom),
    },
  });
  const handoffs = (request: Request) => handleApplicationHandoffsHttp(request, {
    appOrigin, issuer, verifySubject,
    async list(candidateId) {
      const deleted = (await db.send(new GetCommand({ TableName: ledgerTable,
        Key: { pk: `CANDIDATE#${candidateId}`, sk: "DELETED" }, ConsistentRead: true }))).Item;
      if (deleted) return [];
      const rows = await dispatch.listNeedsHuman(candidateId);
      const result = [];
      for (const row of rows) {
        const run = await admission.loadPreviewRun(candidateId, row.runId);
        if (!await admission.hasCurrentConsent(candidateId, row.runId)) continue;
        const lead = (await db.send(new GetCommand({ TableName: ledgerTable,
          Key: { pk: `LEAD#${run.leadId}`, sk: "VERIFIED" }, ConsistentRead: true }))).Item;
        const url = typeof lead?.canonicalUrl === "string"
          ? officialSourceForLead(lead.canonicalUrl) : null;
        if (!url || lead?.jobKey !== officialJobKey(run.job)
          || url.postingId.toLowerCase() !== run.job.requisitionId.toLowerCase()
          || url.source.provider !== run.job.provider
          || typeof lead?.provenance?.title !== "string"
          || typeof lead?.provenance?.company !== "string") {
          throw new Error("Handoff posting metadata is unavailable");
        }
        result.push({ runId: row.runId, blockerCodes: row.blockerCodes,
          createdAt: row.createdAt, title: lead.provenance.title,
          company: lead.provenance.company, officialUrl: lead.canonicalUrl,
          job: run.job });
      }
      return result;
    },
  });
  const board = (request: Request) => handleApplicationBoardHttp(request, {
    appOrigin, issuer, verifySubject,
    list: (candidateId, subjectId, cursor) => boardStore.list(candidateId, subjectId, cursor),
  });
  const control = (request: Request) => handleDispatchControl(request, {
    appOrigin, issuer, verifySubject,
    async apply(candidateId, input) {
      const pk = `CANDIDATE#${candidateId}`;
      const runId = input.runId?.toLowerCase();
      const key = { pk, sk: runId ? `DISPATCH_CONTROL#${runId}` : "DISPATCH_CONTROL" };
      const dispatchKey = { pk, sk: `DISPATCH#${runId}` };
      if (input.action === "status") {
        if (runId && !(await dispatch.read(candidateId, runId))) return undefined;
        const row = (await db.send(new GetCommand({ TableName: ledgerTable,
          Key: key, ConsistentRead: true }))).Item;
        return row ? z.object({ paused: z.boolean(), revision: z.uuid() }).parse(row)
          : { paused: false, revision: null };
      }
      const next = { paused: input.action === "pause", revision: randomUUID() };
      try {
        await db.send(new TransactWriteCommand({ TransactItems: [
          { ConditionCheck: { TableName: ledgerTable, Key: { pk, sk: "DELETED" },
            ConditionExpression: "attribute_not_exists(pk)" } },
          ...(runId ? [{ ConditionCheck: { TableName: ledgerTable, Key: dispatchKey,
            ConditionExpression: "#state IN (:pending, :queued, :launched) AND candidateId = :candidate AND runId = :run",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":pending": "pending_queue", ":queued": "queued", ":launched": "launched",
              ":candidate": candidateId, ":run": runId } } }] : []),
          ...(runId && input.action === "pause" ? [{ ConditionCheck: { TableName: ledgerTable,
            Key: { pk, sk: `TASK#${runId}` },
            ConditionExpression: "attribute_not_exists(pk) OR (realSubmission = :preview AND generation < :limit AND #state IN (:started, :stopped))",
            ExpressionAttributeNames: { "#state": "state" },
            ExpressionAttributeValues: { ":preview": false, ":limit": 2,
              ":started": "started", ":stopped": "stopped" } } }] : []),
          { Put: { TableName: ledgerTable, Item: { ...key, ...next },
            ConditionExpression: input.revision === null ? "attribute_not_exists(pk)" : "revision = :previous",
            ...(input.revision === null ? {} : { ExpressionAttributeValues: { ":previous": input.revision } }) } },
        ] }));
        return next;
      } catch (error) {
        if (error instanceof Error && error.name === "TransactionCanceledException") return undefined;
        throw error;
      }
    },
  });
  return { handleRequest: async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/applications/dispatch-control") {
      return process.env.DISPATCH_CONTROL_ENABLED === "true" ? control(request)
        : new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
    }
    return path === "/api/applications/reviewed-retry" ? retry(request)
      : path === "/api/applications/preintent-recovery"
        ? process.env.PREINTENT_RECOVERY_ENABLED === "true" ? recovery(request)
          : new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } })
      : path === "/api/applications/handoffs" ? handoffs(request)
        : path === "/api/applications/board" ? board(request) : createRun(request);
  },
    processReady: async () => ({ processed: 0, deferred: 0 }) };
}

let cached: ReturnType<typeof runtime> | undefined;
/** Separate Lambda role never receives Stripe keys or browser execution IAM. */
export async function handler(event: HttpApiEvent) {
  try {
    cached ??= runtime();
    return await handleHttpApiEvent(event, cached, required("APP_ORIGIN"));
  } catch {
    return { statusCode: 503, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: true as const };
  }
}

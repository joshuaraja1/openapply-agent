/** Disabled, private read-only slice of the material broker. Mutating
 * reservation/commit and signing are deliberately unavailable here. */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { KmsDataKeys, S3ArtifactStore } from "./aws-artifact-store.js";
import { CandidateVault } from "./candidate-vault.js";
import { DynamoCandidatePlanStatus } from "../hosted/aws-plan-status.js";
import { requireHostedAccess } from "../hosted/entitlement.js";
import { exactClassicGreenhousePost } from "./reviewed-form-action.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";
import { handleOwnerMaterialBrokerOperation,
  type OwnerMaterialBrokerEvent, type OwnerMaterialBrokerResponse,
  type OwnerMaterialBrokerHttpConfig } from "./owner-material-broker-http.js";
import type { OwnerMaterialBrokerBinding } from "./owner-material-broker-scope.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/);
const ownerRow = z.object({ candidateId: uuid, runId: uuid,
  purpose: z.literal("provider-material"), state: z.literal("started"),
  taskArn, leaseToken: uuid, expiresAt: z.number().int().positive(),
  taskDefinitionArn: z.string().min(1), taskRoleArn: z.string().min(1),
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), leadId: uuid,
  consentVersion: z.number().int().positive() });
const runRow = z.object({ candidateId: uuid, runId: uuid,
  profileArtifactId: uuid, jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid, consentVersion: z.number().int().positive(),
  subjectId: z.string().min(1), job: z.object({ provider: z.literal("greenhouse"),
    employerId: z.string().min(1), requisitionId: z.string().min(1) }) });

export interface OwnerMaterialBrokerReadConfig extends OwnerMaterialBrokerHttpConfig {
  region: string;
  kmsEndpointUrl: string;
  ledgerTable: string;
  artifactBucket: string;
  kmsKeyArn: string;
  entitlementTable: string;
  taskDefinitionArn: string;
}

export interface OwnerMaterialBrokerReadPorts {
  db: Pick<DynamoDBDocumentClient, "send">;
  readProfile(candidateId: string, artifactId: string): Promise<Buffer>;
  hasActivePaidAccess(subjectId: string, nowEpoch: number): Promise<boolean>;
}

/** Strongly reloads the current identity and revocation rows for each read.
 * It never returns a binding supplied by the requester. */
export async function loadCurrentOwnerMaterialBinding(
  config: OwnerMaterialBrokerReadConfig, db: Pick<DynamoDBDocumentClient, "send">,
  candidateIdInput: string, runIdInput: string, authenticatedTaskArn: string,
  nowEpoch: number,
  hasPaidAccess: (subjectId: string, nowEpoch: number) => Promise<boolean>):
  Promise<OwnerMaterialBrokerBinding | null> {
  const candidateId = uuid.parse(candidateIdInput);
  const runId = uuid.parse(runIdInput);
  if (!taskArn.safeParse(authenticatedTaskArn).success) return null;
  const pk = `CANDIDATE#${candidateId}`;
  const read = async (sk: string) => (await db.send(new GetCommand({
    TableName: config.ledgerTable, Key: { pk, sk }, ConsistentRead: true }))).Item;
  try {
    const [ownerRaw, deleted, lease, runRaw, consent, permit, browserTask, action] = await Promise.all([
      read(`OWNER_TASK#${runId}`), read("DELETED"), read("LEASE"),
      read(`RUN#${runId}`), read(`CONSENT#${runId}`),
      read(`REAL_SUBMISSION_PERMIT#${runId}`), read(`TASK#${runId}`),
      read(`REVIEWED_FORM_ACTION#${runId}`),
    ]);
    const owner = ownerRow.safeParse(ownerRaw);
    const run = runRow.safeParse(runRaw);
    if (!owner.success || !run.success || deleted
      || owner.data.candidateId !== candidateId || owner.data.runId !== runId
      || owner.data.taskArn !== authenticatedTaskArn || owner.data.expiresAt <= nowEpoch
      || owner.data.taskDefinitionArn !== config.taskDefinitionArn
      || owner.data.taskRoleArn !== config.taskRoleArn
      || run.data.candidateId !== candidateId || run.data.runId !== runId
      || run.data.jobKey !== owner.data.jobKey || run.data.leadId !== owner.data.leadId
      || run.data.consentVersion !== owner.data.consentVersion
      || lease?.ownerToken !== owner.data.leaseToken || lease.runId !== runId
      || !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= nowEpoch
      || consent?.runId !== runId || consent.version !== run.data.consentVersion
      || consent.state !== "granted" || consent.scope !== "apply-one-job"
      || permit?.candidateId !== candidateId || permit.runId !== runId
      || permit.state !== "approved" || permit.jobKey !== run.data.jobKey
      || permit.leadId !== run.data.leadId
      || permit.consentVersion !== run.data.consentVersion
      || browserTask?.state !== "started" || browserTask.realSubmission !== true
      || browserTask.candidateId !== candidateId || browserTask.runId !== runId
      || browserTask.taskDefinitionArn !== permit.taskDefinitionArn
      || browserTask.taskDefinitionArn === owner.data.taskDefinitionArn
      || action?.state !== "reviewed" || action.candidateId !== candidateId
      || action.runId !== runId || action.jobKey !== run.data.jobKey
      || action.leadId !== run.data.leadId
      || action.consentVersion !== run.data.consentVersion
      || action.ownerToken !== owner.data.leaseToken
      || action.taskDefinitionArn !== permit.taskDefinitionArn
      || !Number.isSafeInteger(action.expiresAtEpoch)
      || action.expiresAtEpoch <= nowEpoch
      || !exactClassicGreenhousePost(action.postUrl, run.data.job.employerId,
        run.data.job.requisitionId)
      || !Number.isSafeInteger(permit.expiresAtEpoch)
      || permit.expiresAtEpoch <= nowEpoch) return null;
    const [intent, lead] = await Promise.all([read(run.data.jobKey),
      (async () => (await db.send(new GetCommand({ TableName: config.ledgerTable,
        Key: { pk: `LEAD#${run.data.leadId}`, sk: "VERIFIED" },
        ConsistentRead: true }))).Item)()]);
    if (lead?.leadId !== run.data.leadId || lead.jobKey !== run.data.jobKey
      || lead.status !== "open" || !Number.isSafeInteger(lead.expiresAt)
      || lead.expiresAt <= nowEpoch || lead.embeddedApplicationUrl !== undefined
      || lead.canonicalUrl !== permit.reviewedPostingUrl
      || officialLeadReviewFingerprint(lead) !== permit.reviewedLeadFingerprint
      || officialLeadReviewFingerprint(lead) !== action.reviewedLeadFingerprint)
      return null;
    if (intent?.state !== "submit_intent" || intent.runId !== runId
      || intent.ownerToken !== owner.data.leaseToken
      || intent.consentVersion !== run.data.consentVersion
      || !uuid.safeParse(intent.receiptArtifactId).success
      || intent.receiptSha256 !== undefined || intent.exactJobConfirmed === true)
      return null;
    if (!await hasPaidAccess(run.data.subjectId, nowEpoch)) return null;
    return { candidateId, runId, leaseToken: owner.data.leaseToken,
      taskArn: authenticatedTaskArn, expiresAtEpoch: owner.data.expiresAt,
      approvedProfileArtifactId: run.data.profileArtifactId,
      jobKey: run.data.jobKey, leadId: run.data.leadId,
      reviewedLeadFingerprint: permit.reviewedLeadFingerprint,
      reviewedPostingUrl: permit.reviewedPostingUrl };
  } catch { return null; }
}

/** Only approved profile reads are implemented. The plaintext is zeroed
 * after encoding the bounded response; no generic SDK request is accepted. */
export async function handleAwsOwnerMaterialBrokerRead(event: OwnerMaterialBrokerEvent,
  config: OwnerMaterialBrokerReadConfig, ports: OwnerMaterialBrokerReadPorts,
  nowEpoch = Math.floor(Date.now() / 1_000)): Promise<OwnerMaterialBrokerResponse> {
  return handleOwnerMaterialBrokerOperation(event, config, {
    loadCurrentBinding: (candidateId, runId, callerTaskArn) =>
      loadCurrentOwnerMaterialBinding(config, ports.db, candidateId, runId,
        callerTaskArn, nowEpoch, ports.hasActivePaidAccess),
    execute: async operation => {
      if (operation.kind !== "read-profile")
        throw new Error("Owner material broker operation is disabled");
      const plaintext = await ports.readProfile(operation.candidateId, operation.artifactId);
      try {
        if (!plaintext.byteLength || plaintext.byteLength > 256 * 1024)
          throw new Error("Approved profile is unavailable");
        return { encoding: "base64", bytes: plaintext.toString("base64") };
      } finally { plaintext.fill(0); }
    },
  }, nowEpoch);
}

/** This wiring is not exported as a Lambda handler until deployment review.
 * The template's pinned ZIP must provide its own reviewed index.handler. */
export function createAwsOwnerMaterialBrokerReadPorts(config: OwnerMaterialBrokerReadConfig):
  OwnerMaterialBrokerReadPorts & { close(): void } {
  const dynamo = new DynamoDBClient({ region: config.region });
  const db = DynamoDBDocumentClient.from(dynamo);
  const s3 = new S3Client({ region: config.region });
  const kms = new KMSClient({ region: config.region, endpoint: config.kmsEndpointUrl });
  const vault = new CandidateVault(new KmsDataKeys(kms, config.kmsKeyArn),
    new S3ArtifactStore(s3, config.artifactBucket));
  return { db, readProfile: (candidateId, artifactId) => vault.read(candidateId, artifactId),
    hasActivePaidAccess: async (subjectId, nowEpoch) => {
      const stable = await new DynamoCandidatePlanStatus(db,
        config.entitlementTable).loadStablePaidRows(subjectId);
      if (!stable) return false;
      try {
        const paid = stable.rows.filter(row => row.record.kind !== "free-grant");
        const access = requireHostedAccess(subjectId,
          paid.map(row => row.record), new Date(nowEpoch * 1_000));
        return access.kind !== "free-grant" && paid.some(row =>
          row.sk === `ENTITLEMENT#${access.kind}#${access.sourceId}`);
      } catch { return false; }
    },
    close: () => { dynamo.destroy(); s3.destroy(); kms.destroy(); } };
}

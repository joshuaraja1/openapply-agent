/** A separate, private IAM-authenticated gate for the material-owner signing key.
 * This route is intentionally not deployed until its dedicated role and broker exist. */
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentity, Provider } from "@smithy/types";
import { z } from "zod";
import { validatePrivateGreenhouseReadConfig,
  type PrivateGreenhouseReadConfig } from "./signed-private-greenhouse-read-client.js";
import { exactClassicGreenhousePost } from "./reviewed-form-action.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/);
const definitionArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const clusterArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/);
const roleArn = z.string().regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_-]+$/);
const row = z.object({ candidateId: uuid, runId: uuid,
  state: z.literal("started"), purpose: z.literal("provider-material"),
  leaseToken: uuid, taskArn, taskDefinitionArn: definitionArn,
  taskRoleArn: roleArn, expiresAt: z.number().int().positive(),
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), leadId: uuid,
  consentVersion: z.number().int().positive() });

export interface MaterialAuthorizationScope {
  candidateId: string; runId: string; leaseToken: string; taskArn: string;
  signingSecretArn: string;
}

/** The request contains no applicant data. The task ARN is only a claimed hint;
 * the server derives the authenticated task ID from API Gateway's IAM context. */
export async function authorizeOwnerMaterialBeforeSecret(
  config: PrivateGreenhouseReadConfig, scope: MaterialAuthorizationScope,
  ports: { credentials?: Provider<AwsCredentialIdentity>; fetcher?: typeof fetch } = {}): Promise<string> {
  validatePrivateGreenhouseReadConfig(config);
  const candidateId = uuid.parse(scope.candidateId);
  const runId = uuid.parse(scope.runId);
  const leaseToken = uuid.parse(scope.leaseToken);
  const observedTaskArn = taskArn.parse(scope.taskArn);
  const secretArn = z.string().regex(/^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:openapply\/staging\/owner-material\/[A-Za-z0-9_-]+-[A-Za-z0-9]{6}$/).parse(scope.signingSecretArn);
  const base = new URL(config.privateBaseUrl);
  const path = `/staging/owner-material/authorize/${candidateId}/${runId}`;
  const signer = new SignatureV4({ service: "execute-api", region: config.region,
    credentials: ports.credentials ?? defaultProvider(), sha256: Sha256 });
  const signed = await signer.sign({ method: "POST", protocol: "https:",
    hostname: base.hostname, path, headers: { host: base.hostname,
      "x-openapply-lease-token": leaseToken,
      "x-openapply-task-arn": observedTaskArn,
      "x-openapply-signing-secret-arn": secretArn,
      "content-type": "application/octet-stream" }, body: "" });
  const target = new URL(path, base.origin);
  const response = await (ports.fetcher ?? fetch)(target, { method: "POST",
    headers: signed.headers, body: "", redirect: "manual", credentials: "omit",
    cache: "no-store", signal: AbortSignal.timeout(10_000) });
  const length = response.headers.get("content-length");
  if (response.status !== 200 || response.url !== target.href
    || response.headers.get("content-type")?.split(";", 1)[0] !== "text/plain"
    || (length !== null && (!/^\d+$/.test(length) || Number(length) > 16_384))) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Trusted owner pre-secret authorization was rejected");
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    if (!reader) throw new Error("Trusted owner signing secret is unavailable");
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > 16_384) throw new Error("Trusted owner signing secret is unavailable");
      chunks.push(part.value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  const body = Buffer.concat(chunks, total);
  try {
    if (!body.byteLength)
      throw new Error("Trusted owner signing secret is unavailable");
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } finally {
    body.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

export interface MaterialAuthorizationEvent {
  httpMethod?: unknown;
  pathParameters?: Record<string, unknown> | null;
  headers?: Record<string, unknown> | null;
  multiValueHeaders?: Record<string, unknown> | null;
  body?: unknown;
  requestContext?: { identity?: { userArn?: unknown; vpceId?: unknown } };
}

export interface MaterialAuthorizationConfig {
  ledgerTable: string;
  reviewedTaskRoleArn: string;
  reviewedTaskDefinitionArn: string;
  reviewedClusterArn: string;
  privateVpceId: string;
  signingSecretArn: string;
}

function singleHeader(event: MaterialAuthorizationEvent, name: string): unknown {
  const values = Object.entries(event.headers ?? {})
    .filter(([key]) => key.toLowerCase() === name);
  const multi = Object.entries(event.multiValueHeaders ?? {})
    .filter(([key]) => key.toLowerCase() === name);
  if (values.length !== 1 || multi.length > 1) return undefined;
  const value = values[0]?.[1];
  if (multi.length && (!Array.isArray(multi[0]?.[1])
    || multi[0][1].length !== 1 || multi[0][1][0] !== value)) return undefined;
  return value;
}

/** Only the exact started OWNER_TASK row authorizes a pre-secret read. The
 * decision is short lived; the material service rechecks the lease at issue. */
export async function handleOwnerMaterialAuthorization(event: MaterialAuthorizationEvent,
  db: Pick<DynamoDBDocumentClient, "send">, config: MaterialAuthorizationConfig,
  readSigningSecret: (secretArn: string) => Promise<string>,
  nowEpoch = Math.floor(Date.now() / 1_000)): Promise<{ statusCode: number; body: string;
    headers?: Record<string, string> }> {
  const denied = { statusCode: 403, body: "" };
  if (event.httpMethod !== "POST"
    || (event.body !== "" && event.body !== null && event.body !== undefined)
    || event.requestContext?.identity?.vpceId !== config.privateVpceId
    || !/^vpce-[a-f0-9]+$/.test(config.privateVpceId)
    || !config.ledgerTable.trim()) return denied;
  const candidateId = uuid.safeParse(event.pathParameters?.candidateId);
  const runId = uuid.safeParse(event.pathParameters?.runId);
  const leaseToken = uuid.safeParse(singleHeader(event, "x-openapply-lease-token"));
  const claimedTaskArn = taskArn.safeParse(singleHeader(event, "x-openapply-task-arn"));
  const claimedSecretArn = singleHeader(event, "x-openapply-signing-secret-arn");
  const role = roleArn.safeParse(config.reviewedTaskRoleArn);
  const definition = definitionArn.safeParse(config.reviewedTaskDefinitionArn);
  const cluster = clusterArn.safeParse(config.reviewedClusterArn);
  if (!candidateId.success || !runId.success || !leaseToken.success
    || !claimedTaskArn.success || claimedSecretArn !== config.signingSecretArn
    || !role.success || !definition.success
    || !cluster.success) return denied;
  const parts = role.data.match(/^arn:(aws[a-z-]*):iam::(\d{12}):role\/([^/]+)$/)!;
  const prefix = `arn:${parts[1]}:sts::${parts[2]}:assumed-role/${parts[3]}/`;
  const userArn = event.requestContext?.identity?.userArn;
  if (typeof userArn !== "string" || !userArn.startsWith(prefix)) return denied;
  const taskId = userArn.slice(prefix.length);
  if (!/^[a-f0-9]{32}$/.test(taskId)) return denied;
  const authenticatedTaskArn = cluster.data.replace(":cluster/", ":task/") + `/${taskId}`;
  if (claimedTaskArn.data !== authenticatedTaskArn) return denied;
  try {
    const pk = `CANDIDATE#${candidateId.data}`;
    const read = async (keyPk: string, sk: string) => (await db.send(new GetCommand({
      TableName: config.ledgerTable, Key: { pk: keyPk, sk }, ConsistentRead: true }))).Item;
    const readCandidate = (sk: string) => read(pk, sk);
    const [taskRaw, deleted, lease, run, consent, permit, browserTask, action] = await Promise.all([
      readCandidate(`OWNER_TASK#${runId.data}`), readCandidate("DELETED"),
      readCandidate("LEASE"), readCandidate(`RUN#${runId.data}`),
      readCandidate(`CONSENT#${runId.data}`),
      readCandidate(`REAL_SUBMISSION_PERMIT#${runId.data}`),
      readCandidate(`TASK#${runId.data}`),
      readCandidate(`REVIEWED_FORM_ACTION#${runId.data}`),
    ]);
    const task = row.safeParse(taskRaw);
    const intent = run?.jobKey && /^JOB#[a-f0-9]{64}$/.test(run.jobKey)
      ? await readCandidate(run.jobKey) : null;
    const lead = run?.leadId && uuid.safeParse(run.leadId).success
      ? await read(`LEAD#${run.leadId}`, "VERIFIED") : null;
    let leadFingerprint: string | null = null;
    try { if (lead) leadFingerprint = officialLeadReviewFingerprint(lead); }
    catch { return denied; }
    if (!task.success || task.data.candidateId !== candidateId.data
      || task.data.runId !== runId.data || task.data.leaseToken !== leaseToken.data
      || task.data.taskArn !== authenticatedTaskArn
      || task.data.taskDefinitionArn !== definition.data
      || task.data.taskRoleArn !== role.data || task.data.expiresAt <= nowEpoch
      || deleted || lease?.ownerToken !== leaseToken.data || lease?.runId !== runId.data
      || !Number.isSafeInteger(lease?.expiresAt) || lease.expiresAt <= nowEpoch
      || run?.candidateId !== candidateId.data || run?.runId !== runId.data
      || !Number.isSafeInteger(run?.consentVersion) || run.consentVersion < 1
      || run.jobKey !== task.data.jobKey || run.leadId !== task.data.leadId
      || run.consentVersion !== task.data.consentVersion
      || consent?.runId !== runId.data || consent.version !== run.consentVersion
      || consent.state !== "granted" || consent.scope !== "apply-one-job"
      || action?.candidateId !== candidateId.data || action.runId !== runId.data
      || action.state !== "reviewed" || action.jobKey !== run.jobKey
      || action.leadId !== run.leadId
      || action.consentVersion !== run.consentVersion
      || action.ownerToken !== leaseToken.data
      || !Number.isSafeInteger(action.expiresAtEpoch)
      || action.expiresAtEpoch <= nowEpoch
      || !run.job || !exactClassicGreenhousePost(action.postUrl,
        run.job.employerId, run.job.requisitionId)
      || permit?.candidateId !== candidateId.data || permit.runId !== runId.data
      || permit.state !== "approved" || permit.consentVersion !== run.consentVersion
      || permit.jobKey !== run.jobKey || permit.leadId !== run.leadId
      || action.taskDefinitionArn !== permit.taskDefinitionArn
      || browserTask?.candidateId !== candidateId.data
      || browserTask.runId !== runId.data || browserTask.state !== "started"
      || browserTask.realSubmission !== true
      || browserTask.taskDefinitionArn !== permit.taskDefinitionArn
      || browserTask.taskDefinitionArn === task.data.taskDefinitionArn
      || !Number.isSafeInteger(permit.expiresAtEpoch)
      || permit.expiresAtEpoch <= nowEpoch
      || lead?.leadId !== run.leadId || lead?.jobKey !== run.jobKey
      || lead?.status !== "open" || !Number.isSafeInteger(lead?.expiresAt)
      || (lead?.expiresAt ?? 0) <= nowEpoch || lead?.embeddedApplicationUrl !== undefined
      || lead?.canonicalUrl !== permit.reviewedPostingUrl
      || leadFingerprint !== permit.reviewedLeadFingerprint
      || leadFingerprint !== action.reviewedLeadFingerprint
      || intent?.state !== "submit_intent" || intent.runId !== runId.data
      || intent.ownerToken !== leaseToken.data
      || intent.consentVersion !== run.consentVersion
      || !uuid.safeParse(intent.receiptArtifactId).success
      || intent.receiptSha256 !== undefined || intent.exactJobConfirmed === true)
      return denied;
    const signingKey = await readSigningSecret(config.signingSecretArn);
    if (!signingKey || Buffer.byteLength(signingKey, "utf8") > 16_384) return denied;
    return { statusCode: 200, body: signingKey,
      headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff" } };
  } catch { return denied; }
}

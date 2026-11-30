import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { readTrustedGreenhousePosting, type AuthenticatedReviewedTask,
  type TrustedGreenhouseReadPorts } from "./trusted-greenhouse-read.js";
import { fetchPinnedGreenhousePostingOnce } from "./trusted-greenhouse-read-transport.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);
const taskDefinitionArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const roleArn = z.string().regex(
  /^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_-]+$/);
const clusterArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/);
const taskRow = z.object({ candidateId: uuid, runId: uuid,
  state: z.literal("started"), purpose: z.enum(["provider-read", "provider-material"]),
  taskArn, taskDefinitionArn, taskRoleArn: roleArn,
  expiresAt: z.number().int().positive() });
const browserTaskRow = z.object({ candidateId: uuid, runId: uuid,
  state: z.literal("started"), realSubmission: z.literal(true),
  taskArn, taskDefinitionArn });

/** API Gateway REST proxy event from an AWS_IAM method on a PRIVATE endpoint.
 * The integration must be invokable only by that API, not by browser tasks. */
export interface PrivateReadEvent {
  httpMethod?: unknown;
  pathParameters?: Record<string, unknown> | null;
  queryStringParameters?: Record<string, unknown> | null;
  headers?: Record<string, string | undefined> | null;
  multiValueHeaders?: Record<string, string[] | undefined> | null;
  body?: unknown;
  requestContext?: { identity?: { userArn?: unknown; vpceId?: unknown } };
}

export interface PrivateReadConfig {
  ledgerTable: string;
  reviewedTaskRoleArn: string;
  reviewedTaskDefinitionArn: string;
  reviewedClusterArn: string;
  privateVpceId: string;
  materialTaskRoleArn?: string;
  materialTaskDefinitionArn?: string;
  materialClusterArn?: string;
}

function taskIdFromIamIdentity(raw: unknown, reviewedTaskRoleArn: string): string | null {
  if (typeof raw !== "string") return null;
  const parsed = roleArn.safeParse(reviewedTaskRoleArn);
  if (!parsed.success) return null;
  const role = parsed.data.match(/^arn:(aws[a-z-]*):iam::(\d{12}):role\/([^/]+)$/);
  if (!role) return null;
  const prefix = `arn:${role[1]}:sts::${role[2]}:assumed-role/${role[3]}/`;
  if (!raw.startsWith(prefix)) return null;
  const taskId = raw.slice(prefix.length);
  return /^[a-f0-9]{32}$/.test(taskId) ? taskId : null;
}

/** Resolves identity from AWS's IAM-authenticated request context and a
 * strongly consistent task record. Request headers and claimed ARN are ignored. */
async function authenticatePrivateTaskCaller(event: PrivateReadEvent,
  candidateIdInput: string, runIdInput: string,
  db: Pick<DynamoDBDocumentClient, "send">, config: PrivateReadConfig,
  kind: "owner-read" | "browser-post"):
  Promise<AuthenticatedReviewedTask | null> {
  const candidateId = uuid.safeParse(candidateIdInput);
  const runId = uuid.safeParse(runIdInput);
  if (!candidateId.success || !runId.success
    || !/^vpce-[a-f0-9]+$/.test(config.privateVpceId)
    || event.requestContext?.identity?.vpceId !== config.privateVpceId
    || !taskDefinitionArn.safeParse(config.reviewedTaskDefinitionArn).success
    || !clusterArn.safeParse(config.reviewedClusterArn).success
    || !config.ledgerTable.trim()) return null;
  const materialEnabled = kind === "owner-read"
    && !!config.materialTaskRoleArn && !!config.materialTaskDefinitionArn
    && !!config.materialClusterArn
    && roleArn.safeParse(config.materialTaskRoleArn).success
    && taskDefinitionArn.safeParse(config.materialTaskDefinitionArn).success
    && clusterArn.safeParse(config.materialClusterArn).success
    && config.materialClusterArn.endsWith(":cluster/openapply-staging-owner-material");
  const materialTaskId = materialEnabled
    ? taskIdFromIamIdentity(event.requestContext?.identity?.userArn,
      config.materialTaskRoleArn!) : null;
  const callerTaskId = materialTaskId ?? taskIdFromIamIdentity(
    event.requestContext?.identity?.userArn, config.reviewedTaskRoleArn);
  if (!callerTaskId) return null;
  const expectedDefinition = materialTaskId
    ? config.materialTaskDefinitionArn : config.reviewedTaskDefinitionArn;
  const expectedRole = materialTaskId
    ? config.materialTaskRoleArn : config.reviewedTaskRoleArn;
  const expectedPurpose = materialTaskId ? "provider-material" : "provider-read";
  const expectedClusterArn = materialTaskId ? config.materialClusterArn! : config.reviewedClusterArn;
  const expectedTaskArn = expectedClusterArn.replace(":cluster/", ":task/")
    + `/${callerTaskId}`;
  try {
    const raw = (await db.send(new GetCommand({ TableName: config.ledgerTable,
      Key: { pk: `CANDIDATE#${candidateId.data}`,
        sk: `${kind === "owner-read" ? "OWNER_TASK" : "TASK"}#${runId.data}` },
      ConsistentRead: true }))).Item;
    const task = (kind === "owner-read" ? taskRow : browserTaskRow).safeParse(raw);
    if (!task.success || task.data.candidateId !== candidateId.data
      || task.data.runId !== runId.data
      || task.data.taskDefinitionArn !== expectedDefinition
      || (kind === "owner-read" && "taskRoleArn" in task.data
        && (task.data.taskRoleArn !== expectedRole
          || task.data.purpose !== expectedPurpose))
      || task.data.taskArn !== expectedTaskArn) return null;
    return { candidateId: task.data.candidateId, runId: task.data.runId,
      taskDefinitionArn: task.data.taskDefinitionArn, taskArn: task.data.taskArn };
  } catch { return null; }
}

export function authenticatePrivateReadCaller(event: PrivateReadEvent,
  candidateId: string, runId: string, db: Pick<DynamoDBDocumentClient, "send">,
  config: PrivateReadConfig): Promise<AuthenticatedReviewedTask | null> {
  return authenticatePrivateTaskCaller(event, candidateId, runId, db, config, "owner-read");
}

/** POST retains the separately owned browser TASK row and never accepts an
 * OWNER_TASK identity. Keeping these checks distinct prevents the owner read
 * role from inheriting the one-send route. */
export function authenticatePrivatePostCaller(event: PrivateReadEvent,
  candidateId: string, runId: string, db: Pick<DynamoDBDocumentClient, "send">,
  config: PrivateReadConfig): Promise<AuthenticatedReviewedTask | null> {
  return authenticatePrivateTaskCaller(event, candidateId, runId, db, config, "browser-post");
}

export type PrivateReadResponse = { statusCode: number; headers: Record<string, string>;
  body: string; isBase64Encoded: boolean };

function denied(statusCode: number): PrivateReadResponse {
  return { statusCode, headers: { "cache-control": "no-store",
    "x-content-type-options": "nosniff" }, body: "", isBase64Encoded: false };
}

function signedLeaseHeader(event: PrivateReadEvent): string | null {
  const name = "x-openapply-lease-token";
  const single = Object.entries(event.headers ?? {}).filter(([key]) => key.toLowerCase() === name);
  const multiple = Object.entries(event.multiValueHeaders ?? {})
    .filter(([key]) => key.toLowerCase() === name);
  if (single.length !== 1 || multiple.length > 1
    || (multiple.length === 1 && (multiple[0]![1]?.length !== 1
      || multiple[0]![1]![0] !== single[0]![1]))) return null;
  const token = single[0]![1];
  return typeof token === "string" && uuid.safeParse(token).success ? token : null;
}

/** No URL, arbitrary headers, body, cookies or redirect controls are accepted
 * from the caller. The trusted lead row supplies the only destination. */
export async function handlePrivateGreenhouseRead(event: PrivateReadEvent,
  db: Pick<DynamoDBDocumentClient, "send">, config: PrivateReadConfig,
  loadBinding: TrustedGreenhouseReadPorts["loadBinding"],
  fetchOnce: TrustedGreenhouseReadPorts["fetchOnce"] = fetchPinnedGreenhousePostingOnce): Promise<PrivateReadResponse> {
  if (event.httpMethod !== "GET" && event.httpMethod !== "HEAD") return denied(405);
  if (event.body !== undefined && event.body !== null && event.body !== "") return denied(400);
  const candidateId = event.pathParameters?.candidateId;
  const runId = event.pathParameters?.runId;
  // The exact task's IAM-signed lease header is not placed in an access-log URL.
  const leaseToken = signedLeaseHeader(event);
  const resource = event.queryStringParameters?.resource;
  if (typeof candidateId !== "string" || typeof runId !== "string"
    || leaseToken === null
    || resource !== undefined && resource !== "posting" && resource !== "embed"
    || Object.keys(event.queryStringParameters ?? {}).some(key =>
      key !== "resource")) return denied(400);
  const caller = await authenticatePrivateReadCaller(event, candidateId, runId, db, config);
  if (!caller) return denied(403);
  try {
    const result = await readTrustedGreenhousePosting({ candidateId, runId,
      leaseToken, method: event.httpMethod,
      ...(resource === undefined ? {} : { resource }) }, {
      authenticateCaller: async () => caller, loadBinding, fetchOnce });
    if (!result) return denied(403);
    // REST Lambda proxy responses without BinaryMediaTypes must return text.
    // Reject non-UTF-8 HTML instead of forwarding a base64 string to the task.
    const html = new TextDecoder("utf-8", { fatal: true }).decode(result.body);
    return { statusCode: 200, headers: { "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff" },
      body: html, isBase64Encoded: false };
  } catch { return denied(403); }
}

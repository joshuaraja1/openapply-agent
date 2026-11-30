/** Unwired private broker request boundary. A future Lambda supplies durable
 * binding lookup and the exact reviewed high-level data operations. */
import { z } from "zod";
import { authorizeOwnerMaterialOperation, type OwnerMaterialBrokerBinding,
  type OwnerMaterialBrokerOperation } from "./owner-material-broker-scope.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const roleArn = /^arn:(aws[a-z-]*):iam::(\d{12}):role\/([A-Za-z0-9+=,.@_-]+)$/;
const MAX_REQUEST_BYTES = 3_000_000;

export interface OwnerMaterialBrokerEvent {
  httpMethod?: unknown;
  body?: unknown;
  pathParameters?: Record<string, unknown> | null;
  requestContext?: { identity?: { userArn?: unknown; vpceId?: unknown } };
}

export interface OwnerMaterialBrokerHttpConfig {
  taskRoleArn: string;
  clusterArn: string;
  privateVpceId: string;
}

export interface OwnerMaterialBrokerHttpPorts {
  /** Must strongly read OWNER_TASK, lease, deletion, current run, consent,
   * permit and exact-job intent. Return null on revocation or ambiguity. */
  loadCurrentBinding(candidateId: string, runId: string,
    authenticatedTaskArn: string): Promise<OwnerMaterialBrokerBinding | null>;
  /** Implements only named, tenant-scoped operations; never a generic AWS proxy. */
  execute(operation: Readonly<OwnerMaterialBrokerOperation>,
    binding: Readonly<OwnerMaterialBrokerBinding>): Promise<unknown>;
}

export interface OwnerMaterialBrokerResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function response(statusCode: number, body = ""): OwnerMaterialBrokerResponse {
  return { statusCode, headers: { "cache-control": "no-store",
    "content-type": "application/json", "x-content-type-options": "nosniff" }, body };
}

/** API Gateway AWS_IAM identity is the only task identity source. Caller body
 * can narrow an operation, but cannot create or change a durable binding. */
export async function handleOwnerMaterialBrokerOperation(event: OwnerMaterialBrokerEvent,
  config: OwnerMaterialBrokerHttpConfig, ports: OwnerMaterialBrokerHttpPorts,
  nowEpoch = Math.floor(Date.now() / 1_000)): Promise<OwnerMaterialBrokerResponse> {
  if (event.httpMethod !== "POST" || typeof event.body !== "string"
    || Buffer.byteLength(event.body, "utf8") > MAX_REQUEST_BYTES
    || !/^vpce-[a-f0-9]+$/.test(config.privateVpceId)
    || event.requestContext?.identity?.vpceId !== config.privateVpceId)
    return response(403);
  const role = roleArn.exec(config.taskRoleArn);
  const cluster = /^arn:(aws[a-z-]*):ecs:[a-z0-9-]+:(\d{12}):cluster\/[A-Za-z0-9_-]+$/
    .exec(config.clusterArn);
  const candidateId = uuid.safeParse(event.pathParameters?.candidateId);
  const runId = uuid.safeParse(event.pathParameters?.runId);
  if (!role || !cluster || role[1] !== cluster[1] || role[2] !== cluster[2]
    || !candidateId.success || !runId.success) return response(403);
  const userArn = event.requestContext?.identity?.userArn;
  const prefix = `arn:${role[1]}:sts::${role[2]}:assumed-role/${role[3]}/`;
  if (typeof userArn !== "string" || !userArn.startsWith(prefix)) return response(403);
  const taskId = userArn.slice(prefix.length);
  if (!/^[a-f0-9]{32}$/.test(taskId)) return response(403);
  const authenticatedTaskArn = config.clusterArn.replace(":cluster/", ":task/")
    + `/${taskId}`;
  try {
    const parsed: unknown = JSON.parse(event.body);
    const operation = parsed as OwnerMaterialBrokerOperation;
    const binding = await ports.loadCurrentBinding(candidateId.data, runId.data,
      authenticatedTaskArn);
    if (!binding || binding.taskArn !== authenticatedTaskArn
      || operation.candidateId !== candidateId.data
      || operation.runId !== runId.data) return response(403);
    const allowed = authorizeOwnerMaterialOperation(binding, operation, nowEpoch);
    const result = await ports.execute(allowed, binding);
    const encoded = JSON.stringify({ result });
    if (Buffer.byteLength(encoded, "utf8") > 1_048_576) return response(502);
    return response(200, encoded);
  } catch { return response(403); }
}

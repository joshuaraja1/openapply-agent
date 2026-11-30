import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readPrivateGreenhousePosting, type PrivateGreenhouseReadConfig,
  type PrivateGreenhouseReadScope } from "./signed-private-greenhouse-read-client.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const definitionArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const clusterArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/);
const metadata = z.object({ TaskARN: z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/),
Family: z.string().regex(/^[A-Za-z0-9_-]+$/), Revision: z.union([
  z.string().regex(/^\d+$/), z.number().int().positive()]).transform(String),
Cluster: clusterArn }).passthrough();

export interface OwnerReadTaskEnvironment {
  config: PrivateGreenhouseReadConfig;
  scope: PrivateGreenhouseReadScope;
  expectedTaskDefinitionArn: string;
  expectedClusterArn: string;
  metadataTaskUrl: string;
}

/** ECS metadata is a link-local identity hint, never a caller-supplied URL. */
export function ownerTaskMetadataUrl(env: NodeJS.ProcessEnv): string {
  const metadataBase = new URL(env.ECS_CONTAINER_METADATA_URI_V4 ?? "");
  if (metadataBase.protocol !== "http:" || metadataBase.hostname !== "169.254.170.2"
    || metadataBase.port || !/^\/v4\/[a-f0-9-]{16,80}$/.test(metadataBase.pathname)
    || metadataBase.search || metadataBase.hash) {
    throw new Error("Dedicated owner ECS metadata is unavailable");
  }
  return `${metadataBase.href}/task`;
}

/** The task definition is disabled by default. The private API independently
 * checks the IAM caller, exact OWNER_TASK row, permit, lease and paid access. */
export function ownerReadTaskEnvironment(env: NodeJS.ProcessEnv): OwnerReadTaskEnvironment {
  if (env.OPENAPPLY_OWNER_TASK_MODE !== "greenhouse-read"
    || env.OPENAPPLY_SUBMISSION_MODE !== "disabled") {
    throw new Error("Dedicated owner read task is disabled");
  }
  return {
    config: { privateBaseUrl: String(env.OPENAPPLY_PRIVATE_READ_BASE_URL ?? ""),
      region: String(env.AWS_REGION ?? ""),
      endpointId: String(env.OPENAPPLY_PRIVATE_READ_ENDPOINT_ID ?? "") },
    scope: { candidateId: uuid.parse(env.OPENAPPLY_CANDIDATE_ID),
      runId: uuid.parse(env.OPENAPPLY_RUN_ID),
      leaseToken: uuid.parse(env.OPENAPPLY_LEASE_TOKEN) },
    expectedTaskDefinitionArn: definitionArn.parse(env.OPENAPPLY_OWNER_TASK_DEFINITION_ARN),
    expectedClusterArn: clusterArn.parse(env.OPENAPPLY_OWNER_CLUSTER_ARN),
    metadataTaskUrl: ownerTaskMetadataUrl(env),
  };
}

export async function verifyOwnerTaskMetadata<T extends Pick<OwnerReadTaskEnvironment,
  "metadataTaskUrl" | "expectedTaskDefinitionArn" | "expectedClusterArn">>(input: T,
  fetcher: typeof fetch = fetch): Promise<string> {
  const response = await fetcher(input.metadataTaskUrl, { method: "GET",
    redirect: "manual", signal: AbortSignal.timeout(3_000) });
  const declared = response.headers.get("content-length");
  if (response.status !== 200 || response.url !== input.metadataTaskUrl
    || (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > 16_384))) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Dedicated owner ECS metadata was rejected");
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (!reader) throw new Error("Dedicated owner ECS metadata body is unavailable");
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 16_384) throw new Error("Dedicated owner ECS metadata was oversized");
      chunks.push(part.value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  const bytes = Buffer.concat(chunks, size);
  const observed = metadata.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const match = input.expectedTaskDefinitionArn.match(
    /^(arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}):task-definition\/([A-Za-z0-9_-]+):(\d+)$/);
  if (!match || observed.Family !== match[2] || observed.Revision !== match[3]
    || observed.Cluster !== input.expectedClusterArn
    || !observed.TaskARN.startsWith(`${match[1]}:task/${input.expectedClusterArn.split("/").at(-1)}/`)) {
    throw new Error("Dedicated owner ECS task identity changed");
  }
  return observed.TaskARN;
}

export async function runOwnerReadTask(env: NodeJS.ProcessEnv = process.env,
  ports: { metadataFetch?: typeof fetch;
    read?: typeof readPrivateGreenhousePosting } = {}): Promise<string> {
  const input = ownerReadTaskEnvironment(env);
  await verifyOwnerTaskMetadata(input, ports.metadataFetch);
  const read = ports.read ?? readPrivateGreenhousePosting;
  const posting = await read(input.config, input.scope, "GET", undefined, "posting");
  const embed = await read(input.config, input.scope, "GET", undefined, "embed");
  return createHash("sha256").update("posting\0").update(posting)
    .update("\0embed\0").update(embed).digest("hex");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runOwnerReadTask().then(digest => {
    process.stdout.write(`Dedicated owner posting read: sha256:${digest}\n`);
  }).catch(() => {
    process.stderr.write("Dedicated owner posting read failed\n");
    process.exitCode = 1;
  });
}

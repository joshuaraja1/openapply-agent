import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { captureTrustedGreenhousePost, type TrustedEmployerPostPorts,
  type TrustedPostBinding } from "./trusted-employer-post.js";
import { authenticatePrivateReadCaller, type PrivateReadConfig,
  type PrivateReadEvent } from "./trusted-greenhouse-read-http.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const payload = z.strictObject({ leaseToken: uuid, url: z.url(),
  contentType: z.string().min(1).max(160), cookie: z.string().max(8 * 1024).optional(),
  bodyBase64: z.string().min(4).max(2_800_000) });
const MAX_JSON_BYTES = 2_810_000;

/** A private AWS_IAM API Gateway event. The IAM session and VPC endpoint are
 * checked before any intercepted form bytes are decoded. */
export interface PrivatePostEvent extends PrivateReadEvent {
  headers?: Record<string, string | undefined> | null;
  isBase64Encoded?: unknown;
}

export type PrivatePostResponse = { statusCode: number;
  headers: Record<string, string>; body: string; isBase64Encoded: false };

function response(statusCode: number): PrivatePostResponse {
  return { statusCode, headers: { "cache-control": "no-store",
    "x-content-type-options": "nosniff" }, body: "", isBase64Encoded: false };
}

function exactBase64(raw: string): Buffer | null {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw)) return null;
  const decoded = Buffer.from(raw, "base64");
  if (decoded.byteLength < 1 || decoded.byteLength > 2 * 1024 * 1024
    || decoded.toString("base64") !== raw) {
    decoded.fill(0);
    return null;
  }
  return decoded;
}

/** This adapter has no Lambda export or deployed route. A dedicated owner
 * gateway must bind it to a PRIVATE AWS_IAM method, separate from the browser
 * task, after a consented exact-job response parser and egress review exist. */
export async function handlePrivateGreenhousePost(event: PrivatePostEvent,
  db: Pick<DynamoDBDocumentClient, "send">, config: PrivateReadConfig,
  ports: TrustedEmployerPostPorts): Promise<PrivatePostResponse> {
  if (event.httpMethod !== "POST") return response(405);
  const candidateId = event.pathParameters?.candidateId;
  const runId = event.pathParameters?.runId;
  if (typeof candidateId !== "string" || typeof runId !== "string"
    || !uuid.safeParse(candidateId).success || !uuid.safeParse(runId).success) return response(400);
  const caller = await authenticatePrivateReadCaller(event, candidateId, runId, db, config);
  if (!caller) return response(403);
  if (event.isBase64Encoded !== false || typeof event.body !== "string"
    || Buffer.byteLength(event.body) > MAX_JSON_BYTES
    || !Object.entries(event.headers ?? {}).some(([name, value]) =>
      name.toLowerCase() === "content-type"
      && /^application\/json(?:;\s*charset=utf-8)?$/i.test(value ?? ""))) return response(400);
  let parsed: z.infer<typeof payload>;
  try { parsed = payload.parse(JSON.parse(event.body)); }
  catch { return response(400); }
  const body = exactBase64(parsed.bodyBase64);
  if (!body) return response(400);
  try {
    const boundPorts: TrustedEmployerPostPorts = { ...ports,
      async loadAuthorizedBinding(candidate, run, lease, authenticatedTaskArn): Promise<TrustedPostBinding | null> {
        if (authenticatedTaskArn !== caller.taskArn) return null;
        const binding = await ports.loadAuthorizedBinding(candidate, run, lease,
          authenticatedTaskArn);
        // The caller's task instance, not request JSON, must own the run. The
        // durable claim also fences this task row at the instant of the send.
        return binding?.taskDefinitionArn === caller.taskDefinitionArn
          && binding.taskArn === caller.taskArn ? binding : null;
      },
    };
    const outcome = await captureTrustedGreenhousePost({ candidateId, runId,
      leaseToken: parsed.leaseToken, url: parsed.url,
      contentType: parsed.contentType, ...(parsed.cookie === undefined ? {} : { cookie: parsed.cookie }),
      body }, boundPorts, caller.taskArn);
    return response(outcome === "captured" ? 204 : 202);
  } catch { return response(403); }
  finally { body.fill(0); }
}

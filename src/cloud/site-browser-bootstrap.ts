import { z } from "zod";
import { createHash } from "node:crypto";
import type { DynamoSiteConnectIntents } from "./aws-site-connect-intent.js";
import type { AwsSiteBrowserTasks } from "./aws-site-browser-tasks.js";
import { parseSiteCaptureNonce, parseSiteCapturePublicKey } from "./site-capture-attestation.js";
import { inspectSiteBrowserCertificate } from "./site-browser-certificate.js";
import { authorizeHostedDraftRestore, type HostedDraftRestoreBinding } from "./restore-authorized-hosted-draft.js";
import type { SiteBrowserRelayScope } from "../hosted/site-browser-relay-http.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const payload = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("register").optional(), candidateId: uuid, handoffId: uuid,
    certificate: z.string().max(2048), capturePublicKey: z.string().length(59), captureNonce: z.string().length(64) }),
  z.strictObject({ kind: z.literal("status"), candidateId: uuid, handoffId: uuid }),
  z.strictObject({ kind: z.literal("restore"), candidateId: uuid, handoffId: uuid }),
  z.strictObject({ kind: z.literal("restore-hosted-draft"), candidateId: uuid, handoffId: uuid }),
  z.strictObject({ kind: z.literal("assert-hosted-restore"), candidateId: uuid, handoffId: uuid,
    checkpointSha256: z.string().regex(/^[a-f0-9]{64}$/) }),
]);

/** Private REST API with AWS_IAM. IAM request context must be supplied by API
 * Gateway. No task ARN or endpoint is accepted from the request body. */
export async function registerSiteBrowserTask(event: {
  httpMethod?: unknown; body?: unknown; isBase64Encoded?: unknown;
  requestContext?: { identity?: { userArn?: unknown; vpceId?: unknown } };
}, config: { taskRoleArn: string; clusterArn: string; privateVpceId: string }, ports: {
  intents: Pick<DynamoSiteConnectIntents, "read" | "bindOwnerTask" | "bindOwnerRelayCertificate">;
  tasks: Pick<AwsSiteBrowserTasks, "relayAddress">;
  assertCandidateActive(candidateId: string): Promise<void>;
  restoreFixtureDraft?(candidateId: string, handoffId: string, now: number): Promise<string | undefined>;
  /** Trusted binding lookup. The worker never supplies an artifact or a job. */
  hostedRestore?(scope: SiteBrowserRelayScope): Promise<{
    binding: HostedDraftRestoreBinding;
    ports: Omit<Parameters<typeof authorizeHostedDraftRestore>[1], "loadDraft" | "replacement"> & {
      tasks: Pick<AwsSiteBrowserTasks, "requireStoppedReplacement">;
    };
  }>;
}, now = new Date()): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const result = (statusCode: number) => ({ statusCode, body: "", headers: { "cache-control": "no-store" } });
  if (event.httpMethod !== "POST" || event.isBase64Encoded || typeof event.body !== "string"
    || Buffer.byteLength(event.body, "utf8") > 4096 || !/^vpce-[a-f0-9]+$/.test(config.privateVpceId)
    || event.requestContext?.identity?.vpceId !== config.privateVpceId) return result(403);
  const role = /^arn:(aws[a-z-]*):iam::(\d{12}):role\/([A-Za-z0-9+=,.@_-]+)$/.exec(config.taskRoleArn);
  const cluster = /^arn:(aws[a-z-]*):ecs:[a-z0-9-]+:(\d{12}):cluster\/[A-Za-z0-9_-]+$/.exec(config.clusterArn);
  if (!role || !cluster || role[1] !== cluster[1] || role[2] !== cluster[2]) return result(403);
  const prefix = `arn:${role[1]}:sts::${role[2]}:assumed-role/${role[3]}/`;
  const userArn = event.requestContext?.identity?.userArn;
  if (typeof userArn !== "string" || !userArn.startsWith(prefix)) return result(403);
  const taskId = userArn.slice(prefix.length);
  if (!/^[a-f0-9]{32}$/.test(taskId)) return result(403);

  try {
    const request = payload.parse(JSON.parse(event.body));
    const { candidateId, handoffId } = request;
    const epoch = Math.floor(now.getTime() / 1000);
    const taskArn = config.clusterArn.replace(":cluster/", ":task/") + "/" + taskId;
    await ports.assertCandidateActive(candidateId);
    const intent = await ports.intents.read(candidateId, handoffId);
    if (!intent || intent.candidateId !== candidateId || intent.handoffId !== handoffId
      || intent.state !== "pending" || intent.expiresAtEpoch <= epoch
      || (intent.ownerTaskArn && intent.ownerTaskArn !== taskArn)) return result(403);
    const scope = { candidateId, handoffId, siteHost: intent.siteHost, ownerTaskArn: taskArn };
    await ports.tasks.relayAddress(scope);
    if (request.kind === "restore-hosted-draft" || request.kind === "assert-hosted-restore") {
      if (!ports.hostedRestore || intent.siteHost === "site-browser-fixture.example.test"
        || intent.ownerTaskArn !== taskArn || !intent.ownerRelayFingerprint || !intent.restoreFrom) return result(403);
      const { binding, ports: trusted } = await ports.hostedRestore(scope);
      if (binding.session.candidateId !== candidateId || binding.session.siteHost !== scope.siteHost
        || binding.session.artifactId !== intent.restoreFrom.artifactId
        || binding.session.revision !== intent.restoreFrom.revision) return result(403);
      const { draft } = await authorizeHostedDraftRestore(binding, {
        ...trusted, replacement: { scope, tasks: trusted.tasks, sourceHandoffId: intent.restoreFrom.handoffId },
      });
      const body = JSON.stringify(draft);
      if (request.kind === "assert-hosted-restore") {
        return result(createHash("sha256").update(body).digest("hex") === request.checkpointSha256 ? 204 : 403);
      }
      return { statusCode: 200,
        headers: { "cache-control": "no-store, private", "content-type": "application/json" },
        body };
    }
    if (request.kind === "restore") {
      if (!ports.restoreFixtureDraft || intent.siteHost !== "site-browser-fixture.example.test") return result(403);
      const value = await ports.restoreFixtureDraft(candidateId, handoffId, epoch);
      return value === undefined ? result(204) : { statusCode: 200,
        headers: { "cache-control": "no-store", "content-type": "application/json" },
        body: JSON.stringify({ value }) };
    }
    if (request.kind === "status") {
      return result(intent.ownerTaskArn === taskArn && intent.ownerRelayFingerprint ? 204 : 403);
    }
    const { certificate, capturePublicKey, captureNonce } = request;
    inspectSiteBrowserCertificate(certificate, now);
    parseSiteCapturePublicKey(capturePublicKey);
    parseSiteCaptureNonce(captureNonce);
    if (intent.ownerTaskArn && (intent.capturePublicKey !== capturePublicKey
      || intent.captureNonce !== captureNonce)) return result(403);
    if (!intent.ownerTaskArn) {
      await ports.intents.bindOwnerTask(candidateId, handoffId, taskArn, capturePublicKey, captureNonce, epoch);
    }
    await ports.intents.bindOwnerRelayCertificate(candidateId, handoffId, taskArn, certificate, epoch);
    return result(204);
  } catch { return result(403); }
}

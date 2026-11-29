import { randomBytes, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { DescribeTaskDefinitionCommand, DescribeTasksCommand, type ECSClient } from "@aws-sdk/client-ecs";
import { z } from "zod";
import { canonicalSiteHost } from "./hosted-site-session.js";
import { siteCaptureMessage } from "./site-capture-attestation.js";
import type { DynamoSiteConnectIntents } from "./aws-site-connect-intent.js";
import type { DynamoSiteLoginLaunchStore } from "./site-login-task-launcher.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const ecsArn = /^arn:(aws[a-z-]*):ecs:([a-z0-9-]+):(\d{12}):(.+)$/;
const roleArn = /^arn:(aws[a-z-]*):iam::(\d{12}):role\/([A-Za-z0-9+=,.@_-]+)$/;
const register = z.strictObject({ candidateId: uuid, handoffId: uuid,
  siteHost: z.string().max(253), capturePublicKey: z.string().max(80),
  captureNonce: z.string().regex(/^[a-f0-9]{64}$/) });

export interface SiteLoginRegistrationConfig {
  enabled: boolean;
  clusterArn: string;
  taskDefinitionArn: string;
  taskRoleArn: string;
  privateVpceId: string;
}

export interface SiteLoginIamEvent {
  httpMethod?: unknown;
  body?: unknown;
  requestContext?: { identity?: { userArn?: unknown; vpceId?: unknown } };
}

/** This is a key registration endpoint, never a cookie or browser-state route.
 * API Gateway must enforce AWS_IAM and a private VPC endpoint before invoking
 * it. A caller-supplied task ARN is not accepted. */
export async function registerSiteLoginTaskKey(event: SiteLoginIamEvent,
  config: SiteLoginRegistrationConfig,
  ports: { ecs: Pick<ECSClient, "send">;
    intents: Pick<DynamoSiteConnectIntents, "read" | "bindOwnerTask">;
    launches: Pick<DynamoSiteLoginLaunchStore, "read"> },
  nowEpoch = Math.floor(Date.now() / 1000)): Promise<"bound"> {
  if (!config.enabled || event.httpMethod !== "POST"
    || event.requestContext?.identity?.vpceId !== config.privateVpceId
    || !/^vpce-[a-f0-9]+$/.test(config.privateVpceId)
    || typeof event.body !== "string" || Buffer.byteLength(event.body, "utf8") > 512
    || !Number.isSafeInteger(nowEpoch) || nowEpoch < 1) {
    throw new Error("Site login key registration unavailable");
  }
  const cluster = ecsArn.exec(config.clusterArn);
  const definition = ecsArn.exec(config.taskDefinitionArn);
  const role = roleArn.exec(config.taskRoleArn);
  if (!cluster || !definition || !role || !cluster[4]?.startsWith("cluster/")
    || !/^task-definition\/[A-Za-z0-9_-]+:\d+$/.test(definition[4] ?? "")
    || cluster[1] !== definition[1] || cluster[1] !== role[1]
    || cluster[2] !== definition[2] || cluster[3] !== definition[3]
    || cluster[3] !== role[2]) throw new Error("Site login task configuration invalid");
  const caller = event.requestContext?.identity?.userArn;
  const expectedCaller = `arn:${role[1]}:sts::${role[2]}:assumed-role/${role[3]}/`;
  if (typeof caller !== "string" || !caller.startsWith(expectedCaller)) {
    throw new Error("Site login caller unavailable");
  }
  const taskId = caller.slice(expectedCaller.length);
  if (!/^[a-f0-9]{32}$/.test(taskId)) throw new Error("Site login caller unavailable");
  const input = register.parse(JSON.parse(event.body));
  const host = canonicalSiteHost(input.siteHost);
  if (host !== input.siteHost) throw new Error("Site login host changed");
  const taskArn = `arn:${cluster[1]}:ecs:${cluster[2]}:${cluster[3]}:task/`
    + `${config.clusterArn.split("/").at(-1)}/${taskId}`;
  const described = await ports.ecs.send(new DescribeTasksCommand({
    cluster: config.clusterArn, tasks: [taskArn], include: ["TAGS"] }));
  if ((described.failures?.length ?? 0) !== 0 || described.tasks?.length !== 1) {
    throw new Error("Site login task unavailable");
  }
  const task = described.tasks[0]!;
  if (task.taskArn !== taskArn || task.clusterArn !== config.clusterArn
    || task.taskDefinitionArn !== config.taskDefinitionArn
    || task.lastStatus !== "RUNNING" || task.desiredStatus !== "RUNNING") {
    throw new Error("Site login task identity changed");
  }
  const definitionResult = await ports.ecs.send(new DescribeTaskDefinitionCommand({
    taskDefinition: config.taskDefinitionArn }));
  if (definitionResult.taskDefinition?.taskDefinitionArn !== config.taskDefinitionArn
    || definitionResult.taskDefinition.taskRoleArn !== config.taskRoleArn) {
    throw new Error("Site login task role changed");
  }
  const tags = new Map((task.tags ?? []).map(tag => [tag.key, tag.value]));
  if (task.tags?.length !== 4 || tags.size !== 4
    || tags.get("openapply-purpose") !== "site-sign-in"
    || tags.get("openapply-candidate-id") !== input.candidateId
    || tags.get("openapply-handoff-id") !== input.handoffId
    || tags.get("openapply-site-host") !== host) {
    throw new Error("Site login task scope changed");
  }
  const launch = await ports.launches.read({ candidateId: input.candidateId,
    handoffId: input.handoffId, siteHost: host });
  if (!launch || launch.state !== "started" || launch.taskArn !== taskArn
    || launch.expiresAtEpoch <= nowEpoch) {
    throw new Error("Site login launch not admitted");
  }
  const intent = await ports.intents.read(input.candidateId, input.handoffId);
  if (!intent || intent.state !== "pending" || intent.siteHost !== host
    || intent.expiresAtEpoch <= nowEpoch || intent.createdAtEpoch > nowEpoch
    || intent.ownerTaskArn || intent.capturePublicKey || intent.captureNonce) {
    throw new Error("Site login handoff unavailable");
  }
  await ports.intents.bindOwnerTask(input.candidateId, input.handoffId,
    taskArn, input.capturePublicKey, input.captureNonce, nowEpoch);
  return "bound";
}

/** Called inside the isolated task. The private half stays in task memory;
 * register only the public half and a fresh nonce over the IAM-authenticated
 * private channel. Never log or return the private key. */
export function newSiteLoginTaskKey(): {
  publicKey: string; nonce: string;
  signCapture(input: { candidateId: string; handoffId: string; siteHost: string;
    taskArn: string; capturedAt: string;
    browserState: { cookies: unknown[]; origins: unknown[] } }): string;
} {
  const pair = generateKeyPairSync("ed25519");
  const privateKey: KeyObject = pair.privateKey;
  const publicKey = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const nonce = randomBytes(32).toString("hex");
  return { publicKey, nonce,
    signCapture: input => {
      const message = siteCaptureMessage({ ...input, nonce });
      return sign(null, message, privateKey).toString("base64url");
    } };
}

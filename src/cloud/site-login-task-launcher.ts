import { createHash } from "node:crypto";
import { RunTaskCommand, type ECSClient } from "@aws-sdk/client-ecs";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient }
  from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { canonicalSiteHost } from "./hosted-site-session.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const clusterArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/);
const definitionArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/openapply-staging-site-login:\d+$/);
const taskArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/);
const rowSchema = z.strictObject({ pk: z.string(), sk: z.string(),
  candidateId: uuid, handoffId: uuid, siteHost: z.string(),
  state: z.enum(["reserved", "started", "stopped"]), clientToken: z.string().regex(/^[a-f0-9]{64}$/),
  createdAtEpoch: z.number().int().positive(), expiresAtEpoch: z.number().int().positive(),
  taskArn: taskArn.optional() });
type Row = z.infer<typeof rowSchema>;

export interface SiteLoginLaunchConfig {
  enabled: boolean; clusterArn: string; taskDefinitionArn: string;
  subnetId: string; securityGroupId: string;
  ledgerTable: "openapply-staging-run-ledger";
  siteTable: "openapply-staging-site-sessions";
}
export interface SiteLoginLaunchScope { candidateId: string; handoffId: string; siteHost: string }
const slot = { pk: "LAUNCHER#staging", sk: "SITE_LOGIN_SLOT#0" };

function scopeKey(scope: SiteLoginLaunchScope) {
  return { pk: `CANDIDATE#${uuid.parse(scope.candidateId)}`,
    sk: `SITE_LOGIN_TASK#${uuid.parse(scope.handoffId)}` };
}
function token(scope: SiteLoginLaunchScope): string {
  return createHash("sha256")
    .update(`site-login:${scope.candidateId}:${scope.handoffId}`)
    .digest("hex");
}
function validate(config: SiteLoginLaunchConfig, scope: SiteLoginLaunchScope): void {
  const cluster = clusterArn.parse(config.clusterArn);
  const definition = definitionArn.parse(config.taskDefinitionArn);
  if (!config.enabled || config.ledgerTable !== "openapply-staging-run-ledger"
    || config.siteTable !== "openapply-staging-site-sessions"
    || !/^subnet-[a-f0-9]+$/.test(config.subnetId)
    || !/^sg-[a-f0-9]+$/.test(config.securityGroupId)
    || cluster.slice(0, cluster.indexOf(":cluster/"))
      !== definition.slice(0, definition.indexOf(":task-definition/"))) {
    throw new Error("Site login launcher unavailable");
  }
  scopeKey(scope);
  if (canonicalSiteHost(scope.siteHost) !== scope.siteHost) {
    throw new Error("Site login host changed");
  }
}

/** One global staging slot prevents unbounded sign-in browsers. Reservation
 * atomically checks the permanent deletion marker and pending exact intent.
 * An ambiguous ECS result deliberately retains the slot for reconciliation. */
export class DynamoSiteLoginLaunchStore {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">) {}

  async read(scope: SiteLoginLaunchScope): Promise<Row | null> {
    const key = scopeKey(scope);
    const raw = (await this.db.send(new GetCommand({ TableName: "openapply-staging-run-ledger",
      Key: key, ConsistentRead: true }))).Item;
    if (!raw) return null;
    const row = rowSchema.parse(raw);
    if (row.pk !== key.pk || row.sk !== key.sk
      || row.candidateId !== scope.candidateId || row.handoffId !== scope.handoffId
      || row.siteHost !== scope.siteHost) throw new Error("Site login launch row changed");
    return row;
  }

  async reserve(scope: SiteLoginLaunchScope, config: SiteLoginLaunchConfig,
    nowEpoch: number): Promise<"created" | "existing" | "busy"> {
    validate(config, scope);
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1) throw new Error("Invalid launch clock");
    if (await this.read(scope)) return "existing";
    const row: Row = rowSchema.parse({ ...scopeKey(scope), ...scope,
      state: "reserved", clientToken: token(scope),
      createdAtEpoch: nowEpoch, expiresAtEpoch: nowEpoch + 600 });
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: config.ledgerTable,
          Key: { pk: row.pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: config.siteTable,
          Key: { pk: row.pk, sk: `CONNECT#${scope.handoffId}` },
          ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
            + "AND siteHost=:host AND #state=:pending "
            + "AND attribute_not_exists(ownerTaskArn) AND expiresAtEpoch>:now",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":candidate": scope.candidateId,
            ":handoff": scope.handoffId, ":host": scope.siteHost,
            ":pending": "pending", ":now": nowEpoch } } },
        { ConditionCheck: { TableName: config.siteTable,
          Key: { pk: row.pk, sk: `SITE#${scope.siteHost}` },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: { TableName: config.ledgerTable, Item: row,
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: { TableName: config.ledgerTable,
          Item: { ...slot, candidateId: scope.candidateId,
            handoffId: scope.handoffId, clientToken: row.clientToken },
          ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
      return "created";
    } catch (error) {
      if (error instanceof Error && /ConditionalCheckFailed|TransactionCanceled/.test(error.name)) {
        return await this.read(scope) ? "existing" : "busy";
      }
      throw error;
    }
  }

  async markStarted(scope: SiteLoginLaunchScope, task: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<void> {
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1) throw new Error("Invalid launch clock");
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: "openapply-staging-run-ledger",
        Key: { pk: scopeKey(scope).pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: "openapply-staging-site-sessions",
        Key: { pk: scopeKey(scope).pk, sk: `CONNECT#${scope.handoffId}` },
        ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
          + "AND siteHost=:host AND #state=:pending "
          + "AND attribute_not_exists(ownerTaskArn) AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": scope.candidateId,
          ":handoff": scope.handoffId, ":host": scope.siteHost,
          ":pending": "pending", ":now": nowEpoch } } },
      { Update: { TableName: "openapply-staging-run-ledger", Key: scopeKey(scope),
        UpdateExpression: "SET #state=:started, taskArn=:task",
        ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
          + "AND siteHost=:host AND clientToken=:token "
          + "AND #state=:reserved AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": scope.candidateId,
          ":handoff": scope.handoffId, ":host": scope.siteHost,
          ":token": token(scope), ":reserved": "reserved",
          ":started": "started", ":task": taskArn.parse(task),
          ":now": nowEpoch } } },
      { ConditionCheck: { TableName: "openapply-staging-run-ledger", Key: slot,
        ConditionExpression: "candidateId=:candidate AND handoffId=:handoff AND clientToken=:token",
        ExpressionAttributeValues: { ":candidate": scope.candidateId,
          ":handoff": scope.handoffId, ":token": token(scope) } } },
    ] }));
  }
}

export async function launchSiteLoginTask(scope: SiteLoginLaunchScope,
  config: SiteLoginLaunchConfig,
  ports: { store: DynamoSiteLoginLaunchStore; ecs: Pick<ECSClient, "send"> },
  nowEpoch = Math.floor(Date.now() / 1000)
): Promise<{ state: "pending" | "started"; taskArn?: string }> {
  validate(config, scope);
  const reservation = await ports.store.reserve(scope, config, nowEpoch);
  if (reservation === "busy") throw new Error("Site login capacity unavailable");
  if (reservation === "existing") {
    const row = await ports.store.read(scope);
    if (!row || row.state === "stopped") throw new Error("Site login reservation changed");
    return row.taskArn ? { state: "started", taskArn: row.taskArn } : { state: "pending" };
  }
  const result = await ports.ecs.send(new RunTaskCommand({
    cluster: config.clusterArn, taskDefinition: config.taskDefinitionArn,
    launchType: "FARGATE", platformVersion: "LATEST", count: 1,
    clientToken: token(scope), startedBy: token(scope).slice(0, 32),
    enableECSManagedTags: false, propagateTags: "NONE",
    networkConfiguration: { awsvpcConfiguration: { subnets: [config.subnetId],
      securityGroups: [config.securityGroupId], assignPublicIp: "DISABLED" } },
    tags: [
      { key: "openapply:purpose", value: "site-login" },
      { key: "openapply:candidate", value: scope.candidateId },
      { key: "openapply:handoff", value: scope.handoffId },
      { key: "openapply:site", value: scope.siteHost },
    ],
    overrides: { containerOverrides: [{ name: "site-login", environment: [
      { name: "OPENAPPLY_CANDIDATE_ID", value: scope.candidateId },
      { name: "OPENAPPLY_HANDOFF_ID", value: scope.handoffId },
      { name: "OPENAPPLY_SITE_HOST", value: scope.siteHost },
      { name: "OPENAPPLY_SUBMISSION_MODE", value: "disabled" },
    ] }] },
  }));
  if ((result.failures?.length ?? 0) !== 0 || result.tasks?.length !== 1) {
    throw new Error("Site login ECS launch unavailable");
  }
  const task = result.tasks[0]!;
  const expectedPrefix = config.clusterArn.replace(":cluster/", ":task/") + "/";
  if (!task.taskArn || !taskArn.safeParse(task.taskArn).success
    || !task.taskArn.startsWith(expectedPrefix)
    || task.clusterArn !== config.clusterArn
    || task.taskDefinitionArn !== config.taskDefinitionArn) {
    throw new Error("Site login ECS launch identity changed");
  }
  await ports.store.markStarted(scope, task.taskArn, Math.floor(Date.now() / 1000));
  return { state: "started", taskArn: task.taskArn };
}

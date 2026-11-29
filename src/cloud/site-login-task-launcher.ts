import { createHash } from "node:crypto";
import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand, StopTaskCommand,
  type ECSClient, type RunTaskCommandOutput } from "@aws-sdk/client-ecs";
import { GetCommand, TransactGetCommand, TransactWriteCommand, type DynamoDBDocumentClient }
  from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { canonicalSiteHost } from "./hosted-site-session.js";
import type { ExactSiteSignInTaskStop } from "../hosted/aws-candidate-site-session-cleanup.js";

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
const slotSchema = z.strictObject({ pk: z.literal("LAUNCHER#staging"),
  sk: z.literal("SITE_LOGIN_SLOT#0"), candidateId: uuid, handoffId: uuid,
  siteHost: z.string(), clientToken: z.string().regex(/^[a-f0-9]{64}$/) });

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
function validate(config: SiteLoginLaunchConfig, scope: SiteLoginLaunchScope,
  requireEnabled = true): void {
  const cluster = clusterArn.parse(config.clusterArn);
  const definition = definitionArn.parse(config.taskDefinitionArn);
  if ((requireEnabled && !config.enabled)
    || config.ledgerTable !== "openapply-staging-run-ledger"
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

  /** Redelivery must revalidate the current deletion fence and handoff. A
   * previously admitted task is never returned after the intent expires. */
  async assertAdmitted(scope: SiteLoginLaunchScope, nowEpoch: number): Promise<Row> {
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1) throw new Error("Invalid launch clock");
    const key = scopeKey(scope);
    const result = await this.db.send(new TransactGetCommand({ TransactItems: [
      { Get: { TableName: "openapply-staging-run-ledger",
        Key: { pk: key.pk, sk: "DELETED" } } },
      { Get: { TableName: "openapply-staging-site-sessions",
        Key: { pk: key.pk, sk: `CONNECT#${scope.handoffId}` } } },
      { Get: { TableName: "openapply-staging-run-ledger", Key: key } },
      { Get: { TableName: "openapply-staging-run-ledger", Key: slot } },
    ] }));
    const [deleted, intent, launch, occupied] = result.Responses?.map(item => item.Item) ?? [];
    if (deleted || !intent || intent.candidateId !== scope.candidateId
      || intent.handoffId !== scope.handoffId || intent.siteHost !== scope.siteHost
      || intent.state !== "pending" || intent.expiresAtEpoch <= nowEpoch
      || !launch || !occupied) throw new Error("Site login handoff unavailable");
    const row = rowSchema.parse(launch);
    const slotRow = slotSchema.parse(occupied);
    if (row.pk !== key.pk || row.sk !== key.sk || row.candidateId !== scope.candidateId
      || row.handoffId !== scope.handoffId || row.siteHost !== scope.siteHost
      || row.clientToken !== token(scope) || row.state === "stopped"
      || row.expiresAtEpoch <= nowEpoch
      || (intent.ownerTaskArn !== undefined && intent.ownerTaskArn !== row.taskArn)
      || slotRow.candidateId !== scope.candidateId
      || slotRow.handoffId !== scope.handoffId
      || slotRow.siteHost !== scope.siteHost
      || slotRow.clientToken !== row.clientToken) {
      throw new Error("Site login reservation unavailable");
    }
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
            handoffId: scope.handoffId, siteHost: scope.siteHost,
            clientToken: row.clientToken },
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

  async readSlot(): Promise<SiteLoginLaunchScope & { clientToken: string } | null> {
    const raw = (await this.db.send(new GetCommand({
      TableName: "openapply-staging-run-ledger", Key: slot,
      ConsistentRead: true }))).Item;
    if (!raw) return null;
    const parsed = slotSchema.parse(raw);
    if (canonicalSiteHost(parsed.siteHost) !== parsed.siteHost) {
      throw new Error("Site login slot host changed");
    }
    return parsed;
  }

  async markStopped(scope: SiteLoginLaunchScope, clientToken: string): Promise<void> {
    if (clientToken !== token(scope)) throw new Error("Site login stop token changed");
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { Update: { TableName: "openapply-staging-run-ledger", Key: scopeKey(scope),
        UpdateExpression: "SET #state=:stopped",
        ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
          + "AND siteHost=:host AND clientToken=:token AND #state IN (:reserved,:started)",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": scope.candidateId,
          ":handoff": scope.handoffId, ":host": scope.siteHost,
          ":token": clientToken, ":reserved": "reserved",
          ":started": "started", ":stopped": "stopped" } } },
      { Delete: { TableName: "openapply-staging-run-ledger", Key: slot,
        ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
          + "AND siteHost=:host AND clientToken=:token",
        ExpressionAttributeValues: { ":candidate": scope.candidateId,
          ":handoff": scope.handoffId, ":host": scope.siteHost,
          ":token": clientToken } } },
    ] }));
  }
}

/** A repeated control-plane sweep discovers a task after a lost RunTask
 * response. No task or an ambiguous ECS read keeps the slot occupied; a task
 * is released only after exact identity checks and a STOPPED description. */
export async function reconcileSiteLoginSlot(config: SiteLoginLaunchConfig,
  ports: { store: Pick<DynamoSiteLoginLaunchStore,
    "readSlot" | "read" | "markStopped">; ecs: Pick<ECSClient, "send"> },
  options: { forceStop?: boolean; nowEpoch?: number } = {}
): Promise<"clear" | "pending" | "stopped"> {
  const occupied = await ports.store.readSlot();
  if (!occupied) return "clear";
  const scope = { candidateId: occupied.candidateId,
    handoffId: occupied.handoffId, siteHost: occupied.siteHost };
  validate(config, scope, false);
  const row = await ports.store.read(scope);
  if (!row || row.clientToken !== occupied.clientToken
    || row.state === "stopped") throw new Error("Site login slot disagrees with reservation");
  const nowEpoch = options.nowEpoch ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1) throw new Error("Invalid reconcile clock");
  // A healthy admitted handoff owns this slot until its task exits. Only a
  // deletion barrier or expiry may interrupt that browser session.
  if (!options.forceStop && row.state === "started" && row.expiresAtEpoch > nowEpoch) {
    return "pending";
  }
  let observedArn = row.taskArn;
  if (!observedArn) {
    const listed = await ports.ecs.send(new ListTasksCommand({ cluster: config.clusterArn,
      startedBy: token(scope).slice(0, 32) }));
    if ((listed.taskArns?.length ?? 0) !== 1) return "pending";
    observedArn = listed.taskArns![0];
  }
  const task = taskArn.parse(observedArn);
  const expectedPrefix = config.clusterArn.replace(":cluster/", ":task/") + "/";
  if (!task.startsWith(expectedPrefix)) throw new Error("Site login task cluster changed");
  const described = await ports.ecs.send(new DescribeTasksCommand({
    cluster: config.clusterArn, tasks: [task], include: ["TAGS"] }));
  if ((described.failures?.length ?? 0) !== 0 || described.tasks?.length !== 1) {
    return "pending";
  }
  const item = described.tasks[0]!;
  const tags = new Map((item.tags ?? []).map(tag => [tag.key, tag.value]));
  if (item.taskArn !== task || item.clusterArn !== config.clusterArn
    || item.taskDefinitionArn !== config.taskDefinitionArn
    || item.startedBy !== token(scope).slice(0, 32)
    || item.tags?.length !== 4 || tags.size !== 4
    || tags.get("openapply-purpose") !== "site-sign-in"
    || tags.get("openapply-candidate-id") !== scope.candidateId
    || tags.get("openapply-handoff-id") !== scope.handoffId
    || tags.get("openapply-site-host") !== scope.siteHost) {
    throw new Error("Site login task identity changed");
  }
  if (item.lastStatus !== "STOPPED") {
    await ports.ecs.send(new StopTaskCommand({ cluster: config.clusterArn,
      task, reason: "OpenApply site login handoff cleanup" }));
    return "pending";
  }
  await ports.store.markStopped(scope, occupied.clientToken);
  return "stopped";
}

/** Deletion invokes this even when new launches have been turned off. An
 * unbound pending intent can still own an ECS task after a lost response. */
export async function stopCandidateSiteLoginTasks(candidateIdInput: string,
  config: SiteLoginLaunchConfig,
  ports: Parameters<typeof reconcileSiteLoginSlot>[1]
): Promise<"stopped" | "pending"> {
  const candidateId = uuid.parse(candidateIdInput);
  const occupied = await ports.store.readSlot();
  if (!occupied || occupied.candidateId !== candidateId) return "stopped";
  const outcome = await reconcileSiteLoginSlot(config, ports, { forceStop: true });
  return outcome === "pending" ? "pending" : "stopped";
}

/** Stop a task named by a bound CONNECT row. The task's own tags and
 * idempotency marker must independently prove the same candidate and handoff.
 * A request to stop is not completion; deletion retries until ECS says STOPPED. */
export class EcsExactSiteSignInTaskStop implements ExactSiteSignInTaskStop {
  constructor(private readonly config: SiteLoginLaunchConfig,
    private readonly ecs: Pick<ECSClient, "send">) {}

  async stopAndWait(candidateIdInput: string, taskArnInput: string): Promise<void> {
    const candidateId = uuid.parse(candidateIdInput);
    const task = taskArn.parse(taskArnInput);
    const expectedPrefix = this.config.clusterArn.replace(":cluster/", ":task/") + "/";
    if (!task.startsWith(expectedPrefix)) throw new Error("Site login task cluster changed");
    const described = await this.ecs.send(new DescribeTasksCommand({
      cluster: this.config.clusterArn, tasks: [task], include: ["TAGS"] }));
    if ((described.failures?.length ?? 0) !== 0 || described.tasks?.length !== 1) {
      throw new Error("Site login task status unavailable");
    }
    const item = described.tasks[0]!;
    const tags = new Map((item.tags ?? []).map(tag => [tag.key, tag.value]));
    const scope = { candidateId,
      handoffId: tags.get("openapply-handoff-id") ?? "",
      siteHost: tags.get("openapply-site-host") ?? "" };
    validate(this.config, scope, false);
    if (item.taskArn !== task || item.clusterArn !== this.config.clusterArn
      || item.taskDefinitionArn !== this.config.taskDefinitionArn
      || item.startedBy !== token(scope).slice(0, 32)
      || item.tags?.length !== 4 || tags.size !== 4
      || tags.get("openapply-purpose") !== "site-sign-in"
      || tags.get("openapply-candidate-id") !== candidateId) {
      throw new Error("Site login task identity changed");
    }
    if (item.lastStatus === "STOPPED") return;
    await this.ecs.send(new StopTaskCommand({ cluster: this.config.clusterArn,
      task, reason: "OpenApply candidate account deletion" }));
    throw new Error("Site login task stop pending");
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
    const row = await ports.store.assertAdmitted(scope, nowEpoch);
    return row.taskArn ? { state: "started", taskArn: row.taskArn } : { state: "pending" };
  }
  let result: RunTaskCommandOutput;
  try { result = await ports.ecs.send(new RunTaskCommand({
    cluster: config.clusterArn, taskDefinition: config.taskDefinitionArn,
    launchType: "FARGATE", platformVersion: "LATEST", count: 1,
    clientToken: token(scope), startedBy: token(scope).slice(0, 32),
    enableECSManagedTags: false, propagateTags: "NONE",
    networkConfiguration: { awsvpcConfiguration: { subnets: [config.subnetId],
      securityGroups: [config.securityGroupId], assignPublicIp: "DISABLED" } },
    tags: [
      { key: "openapply-purpose", value: "site-sign-in" },
      { key: "openapply-candidate-id", value: scope.candidateId },
      { key: "openapply-handoff-id", value: scope.handoffId },
      { key: "openapply-site-host", value: scope.siteHost },
    ],
    overrides: { containerOverrides: [{ name: "site-login", environment: [
      { name: "OPENAPPLY_CANDIDATE_ID", value: scope.candidateId },
      { name: "OPENAPPLY_HANDOFF_ID", value: scope.handoffId },
      { name: "OPENAPPLY_SITE_HOST", value: scope.siteHost },
      { name: "OPENAPPLY_SUBMISSION_MODE", value: "disabled" },
    ] }] },
  })); } catch (error) {
    await reconcileSiteLoginSlot(config, ports).catch(() => {});
    throw error;
  }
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
  try { await ports.store.markStarted(scope, task.taskArn, Math.floor(Date.now() / 1000)); }
  catch (error) {
    await reconcileSiteLoginSlot(config, ports).catch(() => {});
    throw error;
  }
  return { state: "started", taskArn: task.taskArn };
}

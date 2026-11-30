import { createHash } from "node:crypto";
import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand, StopTaskCommand,
  type ECSClient } from "@aws-sdk/client-ecs";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient }
  from "@aws-sdk/lib-dynamodb";
import { z } from "zod";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const definitionArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const clusterArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/);
const roleArn = z.string().regex(
  /^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_\/-]+$/);
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const ownerRow = z.object({ pk: z.string(), sk: z.string(), candidateId: uuid,
  runId: uuid, purpose: z.enum(["provider-read", "provider-material"]),
  leaseToken: uuid, jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid, consentVersion: z.number().int().positive(),
  state: z.enum(["reserved", "started", "stopped"]),
  taskDefinitionArn: definitionArn, taskRoleArn: roleArn,
  clientToken: sha, configHash: sha, reservedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(), taskArn: taskArn.optional() });
type OwnerRow = z.infer<typeof ownerRow>;

export interface OwnerReadLaunchConfig {
  enabled: boolean;
  clusterArn: string;
  taskDefinitionArn: string;
  taskRoleArn: string;
  browserTaskDefinitionArn: string;
  subnetId: string;
  securityGroupId: string;
  privateReadBaseUrl: string;
  privateEndpointId: string;
  region: string;
  containerName: "owner-read" | "owner-material";
  ledgerTable: "openapply-staging-run-ledger";
  material?: {
    privateBrokerBaseUrl: string; privateBrokerEndpointId: string;
    signingSecretArn: string; ownerAttesterId: string;
    ownerPublicKeysBase64: string; reviewerPublicKeysBase64: string;
    entitlementTable: string; artifactBucket: string; artifactKmsKeyArn: string;
  };
}

export interface OwnerReadLaunchScope {
  candidateId: string; runId: string; leaseToken: string;
  jobKey: string; leadId: string; consentVersion: number;
}

function keys(scope: OwnerReadLaunchScope) {
  const candidateId = uuid.parse(scope.candidateId);
  const runId = uuid.parse(scope.runId);
  return { pk: `CANDIDATE#${candidateId}`, sk: `OWNER_TASK#${runId}` };
}
const slot = { pk: "LAUNCHER#staging", sk: "OWNER_READ_SLOT#0" };

function validated(config: OwnerReadLaunchConfig, scope: OwnerReadLaunchScope,
  requireEnabled = true): void {
  if ((requireEnabled && !config.enabled)
    || config.ledgerTable !== "openapply-staging-run-ledger"
    || !clusterArn.safeParse(config.clusterArn).success
    || !definitionArn.safeParse(config.taskDefinitionArn).success
    || !definitionArn.safeParse(config.browserTaskDefinitionArn).success
    || config.taskDefinitionArn === config.browserTaskDefinitionArn
    || !roleArn.safeParse(config.taskRoleArn).success
    || !/^subnet-[a-f0-9]+$/.test(config.subnetId)
    || !/^sg-[a-f0-9]+$/.test(config.securityGroupId)
    || !/^vpce-[a-f0-9]+$/.test(config.privateEndpointId)
    || !/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(config.region)
    || !["owner-read", "owner-material"].includes(config.containerName)
    || !/^JOB#[a-f0-9]{64}$/.test(scope.jobKey)
    || !uuid.safeParse(scope.leadId).success
    || !uuid.safeParse(scope.leaseToken).success
    || !Number.isSafeInteger(scope.consentVersion) || scope.consentVersion < 1) {
    throw new Error("Owner read launcher unavailable");
  }
  const cluster = config.clusterArn.match(/^arn:(aws[a-z-]*):ecs:([a-z0-9-]+):(\d{12}):cluster\//);
  const owner = config.taskDefinitionArn.match(/^arn:(aws[a-z-]*):ecs:([a-z0-9-]+):(\d{12}):task-definition\//);
  const browser = config.browserTaskDefinitionArn.match(/^arn:(aws[a-z-]*):ecs:([a-z0-9-]+):(\d{12}):task-definition\//);
  const role = config.taskRoleArn.match(/^arn:(aws[a-z-]*):iam::(\d{12}):role\//);
  const endpoint = new URL(config.privateReadBaseUrl);
  const material = config.material;
  const broker = material ? new URL(material.privateBrokerBaseUrl) : null;
  if (!cluster || !owner || !browser || !role
    || cluster[1] !== owner[1] || cluster[1] !== browser[1] || cluster[1] !== role[1]
    || cluster[2] !== config.region || owner[2] !== config.region || browser[2] !== config.region
    || cluster[3] !== owner[3] || cluster[3] !== browser[3] || cluster[3] !== role[2]
    || endpoint.protocol !== "https:" || endpoint.port || endpoint.username || endpoint.password
    || endpoint.hostname !== endpoint.hostname.toLowerCase()
    || !new RegExp(`^[a-z0-9]{10}-${config.privateEndpointId}\\.execute-api\\.${config.region}\\.amazonaws\\.com$`).test(endpoint.hostname)
    || endpoint.pathname !== "/staging" || endpoint.search || endpoint.hash
    || (config.containerName === "owner-read" && material !== undefined)
    || (config.containerName === "owner-material"
      && !config.clusterArn.endsWith(":cluster/openapply-staging-owner-material"))
    || (config.containerName === "owner-material" && (!material || !broker
      || broker.protocol !== "https:" || broker.port || broker.username || broker.password
      || !new RegExp(`^[a-z0-9]{10}-${material.privateBrokerEndpointId}\\.execute-api\\.${config.region}\\.amazonaws\\.com$`).test(broker.hostname)
      || broker.pathname !== "/staging" || broker.search || broker.hash
      || broker.hostname === endpoint.hostname
      || !/^vpce-[a-f0-9]+$/.test(material.privateBrokerEndpointId)
      || !material.signingSecretArn || !material.ownerAttesterId
      || !material.ownerPublicKeysBase64 || !material.reviewerPublicKeysBase64
      || !material.entitlementTable || !material.artifactBucket || !material.artifactKmsKeyArn))) {
    throw new Error("Owner read launch binding differs from private API");
  }
  keys(scope);
}

function configHash(config: OwnerReadLaunchConfig): string {
  return createHash("sha256").update(JSON.stringify({ cluster: config.clusterArn,
    definition: config.taskDefinitionArn, role: config.taskRoleArn,
    browserDefinition: config.browserTaskDefinitionArn, subnet: config.subnetId,
    securityGroup: config.securityGroupId, endpoint: config.privateReadBaseUrl,
    endpointId: config.privateEndpointId, region: config.region,
    ...(config.material ? { material: config.material } : {}) })).digest("hex");
}

function clientToken(scope: OwnerReadLaunchScope, config: OwnerReadLaunchConfig): string {
  return createHash("sha256").update(`${config.containerName}:${scope.candidateId}:${scope.runId}`).digest("hex");
}

function startedBy(scope: OwnerReadLaunchScope, config: OwnerReadLaunchConfig): string {
  return createHash("sha256").update(`${config.containerName}-started:${scope.runId}`).digest("hex").slice(0, 32);
}

function checks(table: string, scope: OwnerReadLaunchScope, config: OwnerReadLaunchConfig,
  nowEpoch: number): NonNullable<ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]> {
  const { pk } = keys(scope);
  const check = (sk: string, expression: string, values: Record<string, unknown> = {}) => ({
    ConditionCheck: { TableName: table, Key: { pk, sk },
      ConditionExpression: expression,
      ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}) },
  });
  return [
    check("DELETED", "attribute_not_exists(pk)"),
    check(`RUN#${scope.runId}`,
      "candidateId=:candidate AND runId=:run AND jobKey=:job AND leadId=:lead AND consentVersion=:version",
      { ":candidate": scope.candidateId, ":run": scope.runId, ":job": scope.jobKey,
        ":lead": scope.leadId, ":version": scope.consentVersion }),
    check(`TASK#${scope.runId}`,
      "candidateId=:candidate AND runId=:run AND #state=:started AND realSubmission=:real AND taskDefinitionArn=:definition",
      { ":candidate": scope.candidateId, ":run": scope.runId, ":started": "started",
        ":real": true, ":definition": config.browserTaskDefinitionArn }),
    check(`CONSENT#${scope.runId}`, "runId=:run AND #state=:granted AND version=:version",
      { ":run": scope.runId, ":granted": "granted", ":version": scope.consentVersion }),
    check(`DISPATCH#${scope.runId}`, "candidateId=:candidate AND runId=:run AND #state=:launched",
      { ":candidate": scope.candidateId, ":run": scope.runId, ":launched": "launched" }),
    check("LEASE", "ownerToken=:lease AND runId=:run AND expiresAt>:now",
      { ":lease": scope.leaseToken, ":run": scope.runId, ":now": nowEpoch }),
    check(`REAL_SUBMISSION_PERMIT#${scope.runId}`,
      "candidateId=:candidate AND runId=:run AND #state=:approved AND jobKey=:job AND leadId=:lead AND consentVersion=:version AND taskDefinitionArn=:definition AND expiresAtEpoch>:now",
      { ":candidate": scope.candidateId, ":run": scope.runId,
        ":approved": "approved", ":job": scope.jobKey, ":lead": scope.leadId,
        ":version": scope.consentVersion, ":definition": config.browserTaskDefinitionArn,
        ":now": nowEpoch }),
    check(scope.jobKey, "attribute_not_exists(pk)"),
  ].map(item => ({ ConditionCheck: {
    ...item.ConditionCheck, ...(item.ConditionCheck.ConditionExpression.includes("#state")
      ? { ExpressionAttributeNames: { "#state": "state" } } : {}),
  } }));
}

/** The reservation and one global staging slot are atomic. An ambiguous ECS
 * outcome keeps both until a sweep proves the task stopped or never started. */
export class DynamoOwnerReadLaunchStore {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table = "openapply-staging-run-ledger",
    private readonly purpose: "provider-read" | "provider-material" = "provider-read") {
    if (table !== "openapply-staging-run-ledger") throw new Error("Owner launch ledger unavailable");
  }

  async read(scope: OwnerReadLaunchScope): Promise<OwnerRow | null> {
    const key = keys(scope);
    const raw = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: key, ConsistentRead: true }))).Item;
    if (!raw) return null;
    const row = ownerRow.parse(raw);
    if (row.pk !== key.pk || row.sk !== key.sk || row.purpose !== this.purpose)
      throw new Error("Owner launch row binding changed");
    return row;
  }

  async readSlot(): Promise<(OwnerReadLaunchScope & { clientToken: string }) | null> {
    const raw = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: slot, ConsistentRead: true }))).Item;
    if (!raw) return null;
    const parsed = z.object({ pk: z.literal(slot.pk), sk: z.literal(slot.sk),
      candidateId: uuid, runId: uuid, leaseToken: uuid,
      jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), leadId: uuid,
      consentVersion: z.number().int().positive(), clientToken: sha,
      purpose: z.enum(["provider-read", "provider-material"]).optional() })
      .parse(raw);
    if ((parsed.purpose ?? "provider-read") !== this.purpose) return null;
    return parsed;
  }

  async reserve(scope: OwnerReadLaunchScope, config: OwnerReadLaunchConfig,
    nowEpoch: number): Promise<"created" | "existing" | "busy"> {
    if ((config.containerName === "owner-material" ? "provider-material" : "provider-read")
      !== this.purpose) throw new Error("Owner launch store purpose differs");
    const existing = await this.read(scope);
    if (existing) return "existing";
    const row: OwnerRow = ownerRow.parse({ ...keys(scope), candidateId: scope.candidateId,
      runId: scope.runId, leaseToken: scope.leaseToken, jobKey: scope.jobKey,
      leadId: scope.leadId, consentVersion: scope.consentVersion,
      purpose: this.purpose, state: "reserved",
      taskDefinitionArn: config.taskDefinitionArn, taskRoleArn: config.taskRoleArn,
      clientToken: clientToken(scope, config), configHash: configHash(config),
      reservedAt: nowEpoch, expiresAt: nowEpoch + 600 });
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        ...checks(this.table, scope, config, nowEpoch),
        { Put: { TableName: this.table, Item: row,
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: { TableName: this.table, Item: { ...slot,
          candidateId: scope.candidateId, runId: scope.runId,
          leaseToken: scope.leaseToken, jobKey: scope.jobKey,
          leadId: scope.leadId, consentVersion: scope.consentVersion,
          clientToken: row.clientToken, purpose: this.purpose },
          ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
      return "created";
    } catch (error) {
      if (!isConditional(error)) throw error;
      return await this.read(scope) ? "existing" : "busy";
    }
  }

  async markStarted(scope: OwnerReadLaunchScope, config: OwnerReadLaunchConfig,
    task: string, nowEpoch: number): Promise<void> {
    const parsed = taskArn.parse(task);
    const expected = config.clusterArn.replace(":cluster/", ":task/") + "/";
    if (!parsed.startsWith(expected)) throw new Error("Owner ECS task cluster changed");
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      ...checks(this.table, scope, config, nowEpoch),
      { Update: { TableName: this.table, Key: keys(scope),
        UpdateExpression: "SET taskArn=:task, #state=:started",
        ConditionExpression: "clientToken=:token AND configHash=:hash AND leaseToken=:lease AND jobKey=:job AND leadId=:lead AND consentVersion=:version AND #state IN (:reserved,:started) AND (attribute_not_exists(taskArn) OR taskArn=:task)",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":task": parsed, ":started": "started",
          ":reserved": "reserved", ":token": clientToken(scope, config),
          ":hash": configHash(config), ":lease": scope.leaseToken,
          ":job": scope.jobKey, ":lead": scope.leadId,
          ":version": scope.consentVersion } } },
      { ConditionCheck: { TableName: this.table, Key: slot,
        ConditionExpression: "candidateId=:candidate AND runId=:run AND clientToken=:token",
        ExpressionAttributeValues: { ":candidate": scope.candidateId,
          ":run": scope.runId, ":token": clientToken(scope, config) } } },
    ] }));
  }

  async markStopped(scope: OwnerReadLaunchScope, row: OwnerRow): Promise<void> {
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { Update: { TableName: this.table, Key: keys(scope),
        UpdateExpression: "SET #state=:stopped",
        ConditionExpression: "clientToken=:token AND configHash=:hash AND #state IN (:reserved,:started,:stopped)",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":stopped": "stopped", ":reserved": "reserved",
          ":started": "started", ":token": row.clientToken,
          ":hash": row.configHash } } },
      { Delete: { TableName: this.table, Key: slot,
        ConditionExpression: "candidateId=:candidate AND runId=:run AND clientToken=:token",
        ExpressionAttributeValues: { ":candidate": scope.candidateId,
          ":run": scope.runId, ":token": row.clientToken } } },
    ] }));
  }
}

function isConditional(error: unknown): boolean {
  return ["TransactionCanceledException", "ConditionalCheckFailedException"]
    .includes((error as { name?: string })?.name ?? "");
}

export async function launchOwnerReadTask(scope: OwnerReadLaunchScope,
  config: OwnerReadLaunchConfig, ports: { store: DynamoOwnerReadLaunchStore;
    ecs: Pick<ECSClient, "send">;
    authorize(scope: OwnerReadLaunchScope): Promise<boolean> },
  nowEpoch = Math.floor(Date.now() / 1000)):
    Promise<"started" | "existing" | "capacity_busy" | "stopped"> {
  validated(config, scope);
  if (!await ports.authorize(scope)) throw new Error("Owner read launch unauthorized");
  const reserved = await ports.store.reserve(scope, config, nowEpoch);
  if (reserved === "busy") return "capacity_busy";
  const row = await ports.store.read(scope);
  if (!row || row.clientToken !== clientToken(scope, config) || row.configHash !== configHash(config)
    || row.taskDefinitionArn !== config.taskDefinitionArn
    || row.taskRoleArn !== config.taskRoleArn
    || row.leaseToken !== scope.leaseToken || row.jobKey !== scope.jobKey
    || row.leadId !== scope.leadId || row.consentVersion !== scope.consentVersion) {
    throw new Error("Owner launch registry changed");
  }
  if (row.state === "stopped") return "stopped";
  if (row.state === "started") return "existing";
  if (nowEpoch - row.reservedAt > 1200) throw new Error("Owner launch reservation needs reconciliation");
  if (!await ports.authorize(scope)) throw new Error("Owner read launch unauthorized");
  const response = await ports.ecs.send(new RunTaskCommand({ cluster: config.clusterArn,
    taskDefinition: config.taskDefinitionArn, launchType: "FARGATE", count: 1,
    clientToken: row.clientToken, startedBy: startedBy(scope, config),
    enableExecuteCommand: false,
    networkConfiguration: { awsvpcConfiguration: {
      subnets: [config.subnetId], securityGroups: [config.securityGroupId],
      assignPublicIp: "DISABLED" } },
    overrides: { taskRoleArn: config.taskRoleArn,
      containerOverrides: [{ name: config.containerName, environment: [
        { name: "OPENAPPLY_CANDIDATE_ID", value: scope.candidateId },
        { name: "OPENAPPLY_RUN_ID", value: scope.runId },
        { name: "OPENAPPLY_LEASE_TOKEN", value: scope.leaseToken },
        { name: "OPENAPPLY_OWNER_TASK_DEFINITION_ARN", value: config.taskDefinitionArn },
        { name: "OPENAPPLY_OWNER_CLUSTER_ARN", value: config.clusterArn },
        { name: "OPENAPPLY_PRIVATE_READ_BASE_URL", value: config.privateReadBaseUrl },
        { name: "OPENAPPLY_PRIVATE_READ_ENDPOINT_ID", value: config.privateEndpointId },
        ...(config.material ? [
          { name: "OPENAPPLY_PRIVATE_BROKER_BASE_URL", value: config.material.privateBrokerBaseUrl },
          { name: "OPENAPPLY_PRIVATE_BROKER_ENDPOINT_ID", value: config.material.privateBrokerEndpointId },
          { name: "OPENAPPLY_OWNER_SIGNING_SECRET_ARN", value: config.material.signingSecretArn },
          { name: "OPENAPPLY_OWNER_ATTESTER_ID", value: config.material.ownerAttesterId },
          { name: "OPENAPPLY_OWNER_PUBLIC_KEYS_BASE64", value: config.material.ownerPublicKeysBase64 },
          { name: "OPENAPPLY_REVIEWER_PUBLIC_KEYS_BASE64", value: config.material.reviewerPublicKeysBase64 },
          { name: "OPENAPPLY_RUN_LEDGER_TABLE", value: config.ledgerTable },
          { name: "OPENAPPLY_ENTITLEMENT_TABLE", value: config.material.entitlementTable },
          { name: "OPENAPPLY_ARTIFACT_BUCKET", value: config.material.artifactBucket },
          { name: "OPENAPPLY_ARTIFACT_KMS_KEY_ARN", value: config.material.artifactKmsKeyArn },
          { name: "OPENAPPLY_TECTONIC_BIN", value: "/usr/local/bin/tectonic" },
          { name: "OPENAPPLY_TECTONIC_CACHE", value: "/opt/tectonic-cache" },
        ] : []),
      ] }] },
  }));
  const task = response.tasks?.[0]?.taskArn;
  if (response.failures?.length || response.tasks?.length !== 1 || !task) {
    throw new Error("Owner ECS launch needs reconciliation");
  }
  try { await ports.store.markStarted(scope, config, task, nowEpoch); }
  catch (error) {
    await ports.ecs.send(new StopTaskCommand({ cluster: config.clusterArn,
      task, reason: "OpenApply owner read launch lost authorization" })).catch(() => {});
    throw error;
  }
  return "started";
}

/** Revocation and deletion must repeatedly call this until STOPPED. A
 * reserved row without a known task is not erased until ECS proves no task. */
export async function stopOwnerReadTask(scope: OwnerReadLaunchScope,
  config: OwnerReadLaunchConfig, ports: { store: DynamoOwnerReadLaunchStore;
    ecs: Pick<ECSClient, "send"> }, nowEpoch = Math.floor(Date.now() / 1000)):
    Promise<"stopped" | "stopping" | "waiting"> {
  validated(config, scope, false);
  const row = await ports.store.read(scope);
  if (!row || row.state === "stopped") return "stopped";
  // Public keys and private endpoints can rotate while a task is running.
  // Stop by its immutable run token; a changed launch config must not strand it.
  if (row.clientToken !== clientToken(scope, config)
    || row.leaseToken !== scope.leaseToken || row.jobKey !== scope.jobKey
    || row.leadId !== scope.leadId || row.consentVersion !== scope.consentVersion) {
    throw new Error("Owner stop registry changed");
  }
  let task = row.taskArn;
  if (!task) {
    const found = await ports.ecs.send(new ListTasksCommand({ cluster: config.clusterArn,
      startedBy: startedBy(scope, config) }));
    if (found.nextToken || (found.taskArns?.length ?? 0) > 1) {
      throw new Error("Owner ECS tasks need reconciliation");
    }
    task = found.taskArns?.[0];
    if (task && (!taskArn.safeParse(task).success
      || !task.startsWith(config.clusterArn.replace(":cluster/", ":task/") + "/"))) {
      throw new Error("Owner ECS task cluster changed");
    }
    if (!task) {
      if (nowEpoch - row.reservedAt <= 1200) return "waiting";
      // The ECS startedBy index can omit short-lived stopped tasks. A busy
      // cluster cannot prove absence; keep the slot in that case.
      for (const desiredStatus of ["RUNNING", "PENDING"] as const) {
        let cursor: string | undefined;
        do {
          const active = await ports.ecs.send(new ListTasksCommand({
            cluster: config.clusterArn, desiredStatus,
            ...(cursor ? { nextToken: cursor } : {}) }));
          if (active.taskArns?.length) return "waiting";
          cursor = active.nextToken;
        } while (cursor);
      }
      await ports.store.markStopped(scope, row);
      return "stopped";
    }
    await ports.store.markStarted(scope, config, task, nowEpoch).catch(() => {
      // Revocation can make markStarted fail. Keep the reserved row while ECS
      // is stopped by exact ARN; only markStopped after STOPPED observation.
    });
  }
  const described = await ports.ecs.send(new DescribeTasksCommand({
    cluster: config.clusterArn, tasks: [task] }));
  const observed = described.tasks?.find(item => item.taskArn === task);
  if (!observed || described.failures?.length) throw new Error("Owner ECS task state unavailable");
  if (observed.lastStatus === "STOPPED") {
    await ports.store.markStopped(scope, row);
    return "stopped";
  }
  await ports.ecs.send(new StopTaskCommand({ cluster: config.clusterArn,
    task, reason: "OpenApply owner read revoked or expired" }));
  return "stopping";
}

/** Read-only status for the exact leased owner task. A reserved launch remains
 * running/ambiguous until stop reconciliation proves it absent. */
export async function ownerReadTaskStatus(scope: OwnerReadLaunchScope,
  store: DynamoOwnerReadLaunchStore): Promise<"running" | "stopped"> {
  const row = await store.read(scope);
  if (!row || row.leaseToken !== scope.leaseToken || row.jobKey !== scope.jobKey
    || row.leadId !== scope.leadId || row.consentVersion !== scope.consentVersion) {
    throw new Error("Owner task status registry unavailable");
  }
  return row.state === "stopped" ? "stopped" : "running";
}

/** Deletion/revocation hook: the single globally reserved slot is the active
 * task index. Stopped OWNER_TASK tombstones remain indefinitely to prohibit
 * same-run relaunch and must not make deletion fail after many historical runs.
 * The caller must first fence new reservations with DELETED. */
export async function stopCandidateOwnerReadTasks(candidateId: string,
  config: OwnerReadLaunchConfig, ports: { store: DynamoOwnerReadLaunchStore;
    ecs: Pick<ECSClient, "send"> }, nowEpoch = Math.floor(Date.now() / 1000)):
    Promise<"stopped" | "pending"> {
  const requestedId = uuid.parse(candidateId);
  const active = await ports.store.readSlot();
  if (!active || active.candidateId !== requestedId) return "stopped";
  const row = await ports.store.read(active);
  if (!row || row.pk !== `CANDIDATE#${requestedId}`
    || row.sk !== `OWNER_TASK#${active.runId}`
    || row.clientToken !== active.clientToken
    || row.leaseToken !== active.leaseToken || row.jobKey !== active.jobKey
    || row.leadId !== active.leadId || row.consentVersion !== active.consentVersion) {
    throw new Error("Owner read active slot differs from run row");
  }
  if (row.state === "stopped") {
    await ports.store.markStopped(active, row);
    return "stopped";
  }
  const outcome = await stopOwnerReadTask(active, config, ports, nowEpoch);
  return outcome === "stopped" ? "stopped" : "pending";
}

/** Periodic reconciliation runs even while new launches are disabled. A
 * revoked, expired, or indeterminate reservation is kept fenced until ECS
 * confirms STOPPED or absence. */
export async function sweepOwnerReadSlot(config: OwnerReadLaunchConfig,
  ports: { store: DynamoOwnerReadLaunchStore; ecs: Pick<ECSClient, "send">;
    authorize(scope: OwnerReadLaunchScope): Promise<boolean> },
  nowEpoch = Math.floor(Date.now() / 1000)):
    Promise<"empty" | "active" | "stopping" | "waiting" | "stopped"> {
  const scope = await ports.store.readSlot();
  if (!scope) return "empty";
  const row = await ports.store.read(scope);
  if (!row) throw new Error("Owner read slot has no run row");
  if (row.state === "stopped") {
    await ports.store.markStopped(scope, row);
    return "stopped";
  }
  let authorized = false;
  try { authorized = await ports.authorize(scope); } catch { /* fail closed */ }
  if (config.enabled && authorized && row.expiresAt > nowEpoch) return "active";
  return stopOwnerReadTask(scope, config, ports, nowEpoch);
}

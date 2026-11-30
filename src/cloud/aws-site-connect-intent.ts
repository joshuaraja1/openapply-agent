import { createHash, randomUUID } from "node:crypto";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { inspectSiteBrowserCertificate } from "./site-browser-certificate.js";
import { canonicalSiteHost } from "./hosted-site-session.js";
import { parseSiteCaptureNonce, parseSiteCapturePublicKey } from "./site-capture-attestation.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);
// AWS Lambda can run for 15 minutes. A save started just before consent
// expiry must finish or be terminated before cleanup can purge its S3 key.
const SAVE_DRAIN_SECONDS = 15 * 60 + 60;
const certificateFingerprint = z.string().regex(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
const rowSchema = z.strictObject({ pk: z.string(), sk: z.string(),
  candidateId: uuid, handoffId: uuid, siteHost: z.string(),
  state: z.enum(["pending", "consented", "saving", "aborting", "aborted", "saved"]), createdAtEpoch: z.number().int().positive(),
  expiresAtEpoch: z.number().int().positive(), ttlEpoch: z.number().int().positive(),
  ownerTaskArn: taskArn.optional(), ownerRelayFingerprint: certificateFingerprint.optional(),
  ownerRelayCertificate: z.string().max(2048).optional(),
  capturePublicKey: z.string().optional(),
  captureNonce: z.string().optional(), consentedAtEpoch: z.number().int().positive().optional(),
  artifactId: uuid.optional(), savedAtEpoch: z.number().int().positive().optional(),
  restoreFrom: z.strictObject({ handoffId: uuid, artifactId: uuid,
    revision: z.number().int().positive() }).optional(),
  lifecycleState: z.literal("SAVING").optional(),
  lifecycleDueEpoch: z.number().int().positive().optional() });
export type SiteConnectIntent = z.infer<typeof rowSchema>;
const cursorSchema = z.object({ pk: z.string(), sk: z.string(),
  lifecycleState: z.literal("SAVING"), lifecycleDueEpoch: z.number().int().positive() });
export type SiteConnectSaveCursor = z.infer<typeof cursorSchema>;
const sweepCursorSchema = z.object({ pk: z.literal("SWEEP#SITE_SAVE"),
  sk: z.literal("STATE#SAVING"), version: z.number().int().positive(),
  cursor: cursorSchema.optional() });
const sweepKey = { pk: "SWEEP#SITE_SAVE", sk: "STATE#SAVING" };

function key(candidateId: string, handoffId: string) {
  return { pk: `CANDIDATE#${uuid.parse(candidateId)}`, sk: `CONNECT#${uuid.parse(handoffId)}` };
}

/** Account-side, short-lived handoff intent. A URL UUID alone authorizes
 * nothing: every read/write also requires the authenticated candidate ID.
 * No browser state, password or cookie is stored in this row. */
export class DynamoSiteConnectIntents {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, private readonly deletionTable?: string) {
    if (table !== "openapply-staging-site-sessions") throw new Error("Invalid site session table");
    if (deletionTable !== undefined && (!deletionTable.trim() || deletionTable === table)) {
      throw new Error("Invalid deletion fence table");
    }
  }

  async begin(candidateId: string, siteHost: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<string> {
    const host = canonicalSiteHost(siteHost);
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1) throw new Error("Invalid handoff clock");
    const handoffId = randomUUID();
    const lookup = key(candidateId, handoffId);
    await this.db.send(new PutCommand({ TableName: this.table,
      Item: { ...lookup, candidateId, handoffId, siteHost: host, state: "pending",
        createdAtEpoch: nowEpoch, expiresAtEpoch: nowEpoch + 600,
        ttlEpoch: nowEpoch + 86400 },
      ConditionExpression: "attribute_not_exists(pk) AND attribute_not_exists(sk)" }));
    return handoffId;
  }

  /** A staging sandbox admission has one server-configured ID. Concurrent
   * clicks converge on the same intent and never allocate a second slot. */
  async beginSandbox(candidateId: string, handoffId: string, siteHost: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<SiteConnectIntent> {
    if (!this.deletionTable || !Number.isSafeInteger(nowEpoch) || nowEpoch < 1) {
      throw new Error("Sandbox admission is unavailable");
    }
    const host = canonicalSiteHost(siteHost);
    const lookup = key(candidateId, handoffId);
    const existing = await this.read(candidateId, handoffId);
    if (existing && existing.siteHost === host) return existing;
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.deletionTable, Key: { pk: lookup.pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: { TableName: this.table, Item: { ...lookup, candidateId, handoffId, siteHost: host,
          state: "pending", createdAtEpoch: nowEpoch, expiresAtEpoch: nowEpoch + 600, ttlEpoch: nowEpoch + 86400 },
        ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
    } catch (error) {
      const current = await this.read(candidateId, handoffId);
      if (current?.siteHost === host) return current;
      throw error;
    }
    const created = await this.read(candidateId, handoffId);
    if (!created || created.siteHost !== host) throw new Error("Sandbox admission could not be confirmed");
    return created;
  }

  async read(candidateId: string, handoffId: string): Promise<SiteConnectIntent | null> {
    const lookup = key(candidateId, handoffId);
    const raw = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: lookup, ConsistentRead: true }))).Item;
    if (!raw) return null;
    const row = rowSchema.parse(raw);
    if (row.pk !== lookup.pk || row.sk !== lookup.sk || row.candidateId !== candidateId
      || row.handoffId !== handoffId || canonicalSiteHost(row.siteHost) !== row.siteHost
      || (row.restoreFrom && row.restoreFrom.handoffId === handoffId)
      || row.expiresAtEpoch <= row.createdAtEpoch
      || row.expiresAtEpoch - row.createdAtEpoch !== 600
      || row.ttlEpoch < row.expiresAtEpoch
      || (row.state === "pending" && (row.consentedAtEpoch !== undefined || row.artifactId !== undefined))
      || (!!row.ownerTaskArn !== !!row.capturePublicKey
        || !!row.ownerTaskArn !== !!row.captureNonce)
      || (row.ownerRelayFingerprint !== undefined && !row.ownerTaskArn)
      || (!!row.ownerRelayFingerprint !== !!row.ownerRelayCertificate)
      || (row.capturePublicKey !== undefined
        && parseSiteCapturePublicKey(row.capturePublicKey) !== row.capturePublicKey)
      || (row.captureNonce !== undefined
        && parseSiteCaptureNonce(row.captureNonce) !== row.captureNonce)
      || (row.state !== "pending" && (!row.ownerTaskArn || row.consentedAtEpoch === undefined))
      || ((row.state === "consented" || row.state === "saving" || row.state === "aborting"
        || row.state === "aborted" || row.state === "saved")
        && (row.consentedAtEpoch === undefined
        || row.consentedAtEpoch < row.createdAtEpoch
        || row.consentedAtEpoch >= row.expiresAtEpoch))
      || ((row.state === "saving" || row.state === "aborting" || row.state === "aborted"
        || row.state === "saved") && !row.artifactId)
      || (row.state === "consented" && row.artifactId !== undefined)
      || (row.state === "saved" && !row.savedAtEpoch)
      || (row.state !== "saved" && row.savedAtEpoch !== undefined)
      || ((row.state === "saving" || row.state === "aborting")
        !== (row.lifecycleState === "SAVING" && row.lifecycleDueEpoch !== undefined))
      || (row.lifecycleState && (row.lifecycleDueEpoch === undefined
        || row.lifecycleDueEpoch < row.createdAtEpoch
        || row.lifecycleDueEpoch > row.expiresAtEpoch + SAVE_DRAIN_SECONDS))) {
      throw new Error("Site connection intent is invalid");
    }
    return row;
  }

  /** Reserve exactly one successor after Save has confirmed the old task
   * stopped. Retries use the same handoff and ECS idempotency token. */
  async beginSavedReplacement(source: SiteConnectIntent, revision: number,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<SiteConnectIntent> {
    if (!this.deletionTable || source.state !== "saved" || !source.artifactId || !source.ownerTaskArn
      || source.restoreFrom || !Number.isSafeInteger(revision) || revision < 1
      || !Number.isSafeInteger(nowEpoch) || nowEpoch < 1) {
      throw new Error("Saved browser replacement is unavailable");
    }
    const binding = { handoffId: source.handoffId, artifactId: source.artifactId, revision };
    const hash = createHash("sha256").update("openapply-hosted-draft-replacement-v1\0")
      .update(JSON.stringify([source.candidateId, source.siteHost, binding.handoffId, binding.artifactId])).digest("hex");
    const handoffId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
    const lookup = key(source.candidateId, handoffId);
    const host = canonicalSiteHost(source.siteHost);
    const existing = async () => {
      const row = await this.read(source.candidateId, handoffId);
      if (row && (row.siteHost !== host || row.state !== "pending" || row.expiresAtEpoch <= nowEpoch
        || row.restoreFrom?.handoffId !== binding.handoffId || row.restoreFrom.artifactId !== binding.artifactId
        || row.restoreFrom.revision !== revision)) throw new Error("Saved browser successor is unavailable");
      return row;
    };
    const prior = await existing();
    if (prior) return prior;
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.deletionTable, Key: { pk: lookup.pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { ConditionCheck: { TableName: this.table, Key: key(source.candidateId, source.handoffId),
          ConditionExpression: "#state=:saved AND artifactId=:artifact AND ownerTaskArn=:task AND siteHost=:host",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":saved": "saved", ":artifact": binding.artifactId,
            ":task": source.ownerTaskArn, ":host": host } } },
        { ConditionCheck: { TableName: this.table, Key: { pk: lookup.pk, sk: `SITE#${host}` },
          ConditionExpression: "#state=:active AND artifactId=:artifact AND revision=:revision AND expiresAtEpoch>:now",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":active": "active", ":artifact": binding.artifactId,
            ":revision": revision, ":now": nowEpoch } } },
        { Put: { TableName: this.table, Item: { ...lookup, candidateId: source.candidateId, handoffId,
          siteHost: host, state: "pending", restoreFrom: binding, createdAtEpoch: nowEpoch,
          expiresAtEpoch: nowEpoch + 600, ttlEpoch: nowEpoch + 86400 },
        ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
    } catch (error) {
      const raced = await existing();
      if (raced) return raced;
      throw error;
    }
    const created = await existing();
    if (!created) throw new Error("Saved browser successor could not be confirmed");
    return created;
  }

  /** A trusted launcher binds the exact ECS task before the job seeker can
   * consent. An unbound URL cannot become an active site session. */
  async bindOwnerTask(candidateId: string, handoffId: string, ownerTaskArn: string,
    capturePublicKey: string, captureNonce: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<void> {
    const lookup = key(candidateId, handoffId);
    taskArn.parse(ownerTaskArn);
    parseSiteCapturePublicKey(capturePublicKey);
    parseSiteCaptureNonce(captureNonce);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET ownerTaskArn=:task, capturePublicKey=:key, captureNonce=:nonce",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND #state=:pending AND attribute_not_exists(ownerTaskArn) "
        + "AND attribute_not_exists(capturePublicKey) AND attribute_not_exists(captureNonce) "
        + "AND createdAtEpoch<=:now AND expiresAtEpoch>:now",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":pending": "pending", ":task": ownerTaskArn, ":key": capturePublicKey,
        ":nonce": captureNonce, ":now": nowEpoch } }));
  }

  /** The private bootstrap service must verify ECS task identity before
   * invoking this method. The fingerprint fences private ENI reassignment. */
  async bindOwnerRelayCertificate(candidateId: string, handoffId: string,
    ownerTaskArn: string, pem: string, nowEpoch = Math.floor(Date.now() / 1000)): Promise<void> {
    const lookup = key(candidateId, handoffId);
    const cert = inspectSiteBrowserCertificate(pem, new Date(nowEpoch * 1000));
    const fingerprint = certificateFingerprint.parse(cert.fingerprint256);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET ownerRelayFingerprint=:fingerprint, ownerRelayCertificate=:certificate",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff AND ownerTaskArn=:task "
        + "AND #state=:pending AND expiresAtEpoch>:now "
        + "AND (attribute_not_exists(ownerRelayFingerprint) OR ownerRelayFingerprint=:fingerprint)",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":task": taskArn.parse(ownerTaskArn), ":fingerprint": fingerprint, ":certificate": cert.toString(),
        ":pending": "pending", ":now": nowEpoch },
    }));
  }

  /** Called only after the signed-in job seeker explicitly clicks Save on the
   * future handoff page. This records consent; it never stores browser state.
   * A separate trusted task must prove capture ownership before activation. */
  async consent(candidateId: string, handoffId: string, siteHost: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<void> {
    const lookup = key(candidateId, handoffId);
    const host = canonicalSiteHost(siteHost);
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1) throw new Error("Invalid handoff clock");
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:consented, consentedAtEpoch=:now",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff AND siteHost=:host "
        + "AND #state=:pending AND attribute_exists(ownerTaskArn) "
        + "AND attribute_exists(capturePublicKey) AND attribute_exists(captureNonce) "
        + "AND createdAtEpoch<=:now AND expiresAtEpoch>:now",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":host": host, ":pending": "pending", ":consented": "consented", ":now": nowEpoch } }));
  }

  async requireConsented(candidateId: string, handoffId: string, siteHost: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<SiteConnectIntent> {
    const row = await this.read(candidateId, handoffId);
    if (!row || row.siteHost !== canonicalSiteHost(siteHost)
      || row.state !== "consented" || !row.ownerTaskArn || !row.capturePublicKey
      || !row.captureNonce || row.expiresAtEpoch <= nowEpoch) {
      throw new Error("Site connection consent is unavailable");
    }
    return row;
  }

  /** The artifact ID is durably reserved before any encrypted upload. A crash
   * leaves a specific object for an operator/sweeper to reconcile. */
  async reserveSave(candidateId: string, handoffId: string, siteHost: string,
    artifactId: string, nowEpoch = Math.floor(Date.now() / 1000)): Promise<void> {
    const lookup = key(candidateId, handoffId);
    uuid.parse(artifactId);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:saving, artifactId=:artifact, "
        + "lifecycleState=:lifecycle, lifecycleDueEpoch=expiresAtEpoch+:drain",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff AND siteHost=:host "
        + "AND #state=:consented AND attribute_exists(ownerTaskArn) "
        + "AND attribute_exists(capturePublicKey) AND attribute_exists(captureNonce) "
        + "AND attribute_not_exists(artifactId) AND expiresAtEpoch>:now",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":host": canonicalSiteHost(siteHost), ":consented": "consented",
        ":saving": "saving", ":lifecycle": "SAVING",
        ":drain": SAVE_DRAIN_SECONDS,
        ":artifact": artifactId, ":now": nowEpoch } }));
  }

  async requireSaving(candidateId: string, handoffId: string, siteHost: string,
    artifactId: string, ownerTaskArn: string, capturePublicKey: string,
    captureNonce: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<SiteConnectIntent> {
    const row = await this.read(candidateId, handoffId);
    if (!row || row.siteHost !== canonicalSiteHost(siteHost) || row.state !== "saving"
      || row.artifactId !== uuid.parse(artifactId) || row.ownerTaskArn !== taskArn.parse(ownerTaskArn)
      || row.capturePublicKey !== parseSiteCapturePublicKey(capturePublicKey)
      || row.captureNonce !== parseSiteCaptureNonce(captureNonce)
      || row.expiresAtEpoch <= nowEpoch) throw new Error("Site save reservation is unavailable");
    return row;
  }

  async markSaved(candidateId: string, handoffId: string, artifactId: string,
    siteHost: string, revision: number,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<void> {
    const lookup = key(candidateId, handoffId);
    uuid.parse(artifactId);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error("Invalid site session revision");
    }
    if (!this.deletionTable) throw new Error("Site save requires a deletion fence table");
    await this.db.send(new TransactWriteCommand({ ClientRequestToken: handoffId,
      TransactItems: [{ ConditionCheck: { TableName: this.deletionTable,
        Key: { pk: lookup.pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table,
        Key: { pk: lookup.pk, sk: `SITE#${canonicalSiteHost(siteHost)}` },
        ConditionExpression: "candidateId=:candidate AND siteHost=:host "
          + "AND #state=:active AND artifactId=:artifact AND revision=:revision "
          + "AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": candidateId,
          ":host": siteHost, ":active": "active", ":artifact": artifactId,
          ":revision": revision, ":now": nowEpoch } } },
      { Update: { TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:saved, savedAtEpoch=:now "
        + "REMOVE lifecycleState, lifecycleDueEpoch",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND #state=:saving AND artifactId=:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":saving": "saving", ":saved": "saved", ":artifact": artifactId,
        ":now": nowEpoch } } }] }));
  }

  /** Call only after all S3 object versions have been purged. */
  async abortSave(candidateId: string, handoffId: string, artifactId: string): Promise<void> {
    const lookup = key(candidateId, handoffId);
    uuid.parse(artifactId);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:consented REMOVE artifactId, lifecycleState, lifecycleDueEpoch",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND #state=:saving AND artifactId=:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":saving": "saving", ":consented": "consented", ":artifact": artifactId } }));
  }

  /** Fence any late activation before stopping the owner and purging S3. */
  async beginAbortSave(candidateId: string, handoffId: string,
    artifactId: string): Promise<void> {
    const lookup = key(candidateId, handoffId);
    uuid.parse(artifactId);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:aborting",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND #state=:saving AND artifactId=:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":saving": "saving", ":aborting": "aborting", ":artifact": artifactId } }));
  }

  /** The tombstone keeps the exact object ID for audit, without its contents. */
  async completeAbortSave(candidateId: string, handoffId: string,
    artifactId: string): Promise<void> {
    const lookup = key(candidateId, handoffId);
    uuid.parse(artifactId);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:aborted REMOVE lifecycleState, lifecycleDueEpoch",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND #state=:aborting AND artifactId=:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":aborting": "aborting", ":aborted": "aborted", ":artifact": artifactId } }));
  }

  /** Eventual index is a bounded hint; the reconciler re-reads each row. */
  async listDueSaves(nowEpoch: number, limit = 25,
    cursor?: SiteConnectSaveCursor): Promise<{
      rows: SiteConnectIntent[]; cursor?: SiteConnectSaveCursor }> {
    if (!Number.isSafeInteger(nowEpoch) || nowEpoch < 1
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
      throw new Error("Invalid save sweep bound");
    }
    const start = cursor ? cursorSchema.parse(cursor) : undefined;
    const result = await this.db.send(new QueryCommand({ TableName: this.table,
      IndexName: "LifecycleDueIndex",
      KeyConditionExpression: "lifecycleState=:state AND lifecycleDueEpoch<=:now",
      ExpressionAttributeValues: { ":state": "SAVING", ":now": nowEpoch },
      Limit: limit, ...(start ? { ExclusiveStartKey: start } : {}) }));
    const rows = (result.Items ?? []).map(item => rowSchema.parse(item));
    for (const row of rows) {
      if (row.pk !== key(row.candidateId, row.handoffId).pk
        || row.sk !== key(row.candidateId, row.handoffId).sk) {
        throw new Error("Invalid due save intent identity");
      }
    }
    const next = result.LastEvaluatedKey
      ? cursorSchema.parse(result.LastEvaluatedKey) : undefined;
    return { rows, ...(next ? { cursor: next } : {}) };
  }

  async readSweepCursor(): Promise<{ version: number; cursor?: SiteConnectSaveCursor }> {
    const raw = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: sweepKey, ConsistentRead: true }))).Item;
    if (!raw) return { version: 0 };
    const row = sweepCursorSchema.parse(raw);
    return { version: row.version, ...(row.cursor ? { cursor: row.cursor } : {}) };
  }

  /** Advance before processing. Failed rows remain due and are retried when
   * the cursor wraps, without starving every later job seeker. */
  async advanceSweepCursor(priorVersion: number,
    cursor: SiteConnectSaveCursor | undefined, nowEpoch: number): Promise<void> {
    if (!Number.isSafeInteger(priorVersion) || priorVersion < 0
      || priorVersion >= Number.MAX_SAFE_INTEGER
      || !Number.isSafeInteger(nowEpoch) || nowEpoch < 1) {
      throw new Error("Invalid save sweep cursor version or clock");
    }
    const next = cursor ? cursorSchema.parse(cursor) : undefined;
    await this.db.send(new UpdateCommand({ TableName: this.table,
      Key: sweepKey,
      UpdateExpression: next
        ? "SET #version=:next, cursor=:cursor, updatedAtEpoch=:now"
        : "SET #version=:next, updatedAtEpoch=:now REMOVE cursor",
      ConditionExpression: priorVersion === 0
        ? "attribute_not_exists(pk)" : "#version=:prior",
      ExpressionAttributeNames: { "#version": "version" },
      ExpressionAttributeValues: { ":next": priorVersion + 1,
        ":now": nowEpoch, ...(priorVersion ? { ":prior": priorVersion } : {}),
        ...(next ? { ":cursor": next } : {}) } }));
  }
}

import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { canonicalSiteHost } from "./hosted-site-session.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const rowSchema = z.strictObject({
  pk: z.string(), sk: z.string(), candidateId: uuid, siteHost: z.string(),
  artifactId: uuid, revision: z.number().int().positive(),
  state: z.enum(["active", "revoked"]),
  expiresAtEpoch: z.number().int().positive(),
  createdAtEpoch: z.number().int().positive(),
  revokedAtEpoch: z.number().int().positive().optional(),
  purgeComplete: z.boolean().optional(),
  ttlEpoch: z.number().int().positive().optional(),
  lifecycleState: z.enum(["ACTIVE", "REVOKED"]).optional(),
  lifecycleDueEpoch: z.number().int().positive().optional(),
});
export type HostedSiteSessionRow = z.infer<typeof rowSchema>;
const dueCursorSchema = z.object({
  pk: z.string(), sk: z.string(), lifecycleState: z.enum(["ACTIVE", "REVOKED"]),
  lifecycleDueEpoch: z.number().int().positive(),
});
export type SiteSessionDueCursor = z.infer<typeof dueCursorSchema>;
const sweepCursorRowSchema = z.object({
  pk: z.literal("SWEEP#SITE_SESSION"),
  sk: z.enum(["STATE#ACTIVE", "STATE#REVOKED"]),
  version: z.number().int().positive(),
  cursor: dueCursorSchema.optional(),
});

function sweepCursorKey(state: "ACTIVE" | "REVOKED") {
  return { pk: "SWEEP#SITE_SESSION", sk: `STATE#${state}` };
}

function key(candidateId: string, siteHost: string) {
  return { pk: `CANDIDATE#${uuid.parse(candidateId)}`, sk: `SITE#${canonicalSiteHost(siteHost)}` };
}
function epoch(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("Site session clock is invalid");
  return value;
}

/** A dedicated account-side table; never accessible through browser task IAM.
 * Strongly consistent reads and conditional writes fence stale session grants. */
export class DynamoHostedSiteSessionRegistry {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, private readonly deletionTable?: string) {
    if (table !== "openapply-staging-site-sessions") {
      throw new Error("Invalid site session registry table");
    }
    if (deletionTable !== undefined && (!deletionTable.trim() || deletionTable === table)) {
      throw new Error("Invalid deletion fence table");
    }
  }

  private deletionFence(candidateId: string) {
    if (!this.deletionTable) throw new Error("Site activation requires a deletion fence table");
    return { ConditionCheck: { TableName: this.deletionTable,
      Key: { pk: `CANDIDATE#${uuid.parse(candidateId)}`, sk: "DELETED" },
      ConditionExpression: "attribute_not_exists(pk)" } };
  }

  private savingIntentFence(candidateId: string, handoffId: string,
    siteHost: string, artifactId: string, nowEpoch: number) {
    return { ConditionCheck: { TableName: this.table,
      Key: { pk: `CANDIDATE#${uuid.parse(candidateId)}`,
        sk: `CONNECT#${uuid.parse(handoffId)}` },
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND siteHost=:host AND #state=:saving AND artifactId=:artifact "
        + "AND expiresAtEpoch>:now",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":host": canonicalSiteHost(siteHost), ":saving": "saving",
        ":artifact": uuid.parse(artifactId), ":now": epoch(nowEpoch) } } };
  }

  async read(candidateId: string, siteHost: string): Promise<HostedSiteSessionRow | null> {
    const lookup = key(candidateId, siteHost);
    const item = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: lookup, ConsistentRead: true }))).Item;
    if (!item) return null;
    const row = rowSchema.parse(item);
    if (row.pk !== lookup.pk || row.sk !== lookup.sk || row.candidateId !== candidateId
      || row.siteHost !== siteHost || (row.state === "active" && (row.revokedAtEpoch
        || row.purgeComplete || row.ttlEpoch || row.lifecycleState !== "ACTIVE"
        || row.lifecycleDueEpoch !== row.expiresAtEpoch))
      || (row.state === "revoked" && !row.purgeComplete
        && (row.lifecycleState !== "REVOKED" || row.lifecycleDueEpoch !== row.revokedAtEpoch))
      || (row.state === "revoked" && row.purgeComplete
        && (row.lifecycleState || row.lifecycleDueEpoch))) {
      throw new Error("Site session registry identity is invalid");
    }
    return row;
  }

  /** First activation only. Upload an encrypted, create-only object first;
   * on a failed conditional write the trusted service must purge the orphan. */
  async activateFirst(candidateId: string, siteHost: string, artifactId: string,
    nowEpoch: number, expiresAtEpoch: number, handoffId: string): Promise<void> {
    const lookup = key(candidateId, siteHost);
    uuid.parse(artifactId);
    if (epoch(expiresAtEpoch) <= epoch(nowEpoch) || expiresAtEpoch - nowEpoch > 30 * 86400) {
      throw new Error("Site session expiration is invalid");
    }
    await this.db.send(new TransactWriteCommand({ ClientRequestToken: artifactId,
      TransactItems: [this.deletionFence(candidateId),
        this.savingIntentFence(candidateId, handoffId, siteHost, artifactId, nowEpoch),
        { Put: { TableName: this.table,
        Item: { ...lookup, candidateId, siteHost, artifactId, revision: 1,
          state: "active", createdAtEpoch: nowEpoch, expiresAtEpoch,
          lifecycleState: "ACTIVE", lifecycleDueEpoch: expiresAtEpoch },
        ConditionExpression: "attribute_not_exists(pk) AND attribute_not_exists(sk)" } }] }));
  }

  /** A reconnect is permitted only after old browser tasks stopped and every
   * version of the revoked encrypted object was purged. */
  async activateAfterPurge(candidateId: string, siteHost: string, priorRevision: number,
    artifactId: string, nowEpoch: number, expiresAtEpoch: number,
    handoffId: string): Promise<void> {
    const lookup = key(candidateId, siteHost);
    uuid.parse(artifactId);
    if (!Number.isSafeInteger(priorRevision) || priorRevision < 1
      || epoch(expiresAtEpoch) <= epoch(nowEpoch)
      || expiresAtEpoch - nowEpoch > 30 * 86400) {
      throw new Error("Site session reconnect is invalid");
    }
    await this.db.send(new TransactWriteCommand({ ClientRequestToken: artifactId,
      TransactItems: [this.deletionFence(candidateId),
        this.savingIntentFence(candidateId, handoffId, siteHost, artifactId, nowEpoch),
        { Update: { TableName: this.table, Key: lookup,
      UpdateExpression: "SET artifactId=:artifact, revision=:next, #state=:active, "
        + "expiresAtEpoch=:expires, createdAtEpoch=:now, lifecycleState=:lifecycle, "
        + "lifecycleDueEpoch=:expires REMOVE revokedAtEpoch, purgeComplete, ttlEpoch",
      ConditionExpression: "candidateId=:candidate AND siteHost=:host AND revision=:prior "
        + "AND #state=:revoked AND purgeComplete=:yes AND artifactId<>:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":host": siteHost,
        ":prior": priorRevision, ":next": priorRevision + 1, ":artifact": artifactId,
        ":active": "active", ":revoked": "revoked", ":lifecycle": "ACTIVE", ":yes": true,
        ":expires": expiresAtEpoch, ":now": nowEpoch } } }] }));
  }

  /** Revocation is the first durable step, before task stop or S3 purge. */
  async revoke(candidateId: string, siteHost: string, revision: number,
    artifactId: string, nowEpoch: number): Promise<void> {
    const lookup = key(candidateId, siteHost);
    uuid.parse(artifactId);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid session revision");
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:revoked, revokedAtEpoch=:now, purgeComplete=:no, "
        + "lifecycleState=:lifecycle, lifecycleDueEpoch=:now",
      ConditionExpression: "candidateId=:candidate AND siteHost=:host AND revision=:revision "
        + "AND artifactId=:artifact AND #state=:active",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":host": siteHost,
        ":revision": revision, ":artifact": artifactId, ":active": "active",
        ":revoked": "revoked", ":lifecycle": "REVOKED", ":no": false,
        ":now": epoch(nowEpoch) } }));
  }

  /** Set TTL only after deletion is complete. DynamoDB TTL is asynchronous;
   * access checks always inspect state/expiry, never rely on TTL for denial. */
  async confirmPurged(candidateId: string, siteHost: string, revision: number,
    artifactId: string, nowEpoch: number): Promise<void> {
    const lookup = key(candidateId, siteHost);
    uuid.parse(artifactId);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid session revision");
    const now = epoch(nowEpoch);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET purgeComplete=:yes, ttlEpoch=:ttl "
        + "REMOVE lifecycleState, lifecycleDueEpoch",
      ConditionExpression: "candidateId=:candidate AND siteHost=:host AND revision=:revision "
        + "AND artifactId=:artifact AND #state=:revoked AND purgeComplete=:no",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":host": siteHost,
        ":revision": revision, ":artifact": artifactId, ":revoked": "revoked",
        ":no": false, ":yes": true, ":ttl": now + 90 * 86400 } }));
  }

  async requireActive(candidateId: string, siteHost: string, artifactId: string,
    revision: number, nowEpoch: number): Promise<HostedSiteSessionRow> {
    if (!this.deletionTable) throw new Error("Site session read requires a deletion fence table");
    const row = await this.read(candidateId, siteHost);
    if (!row || row.state !== "active" || row.artifactId !== artifactId
      || row.revision !== revision || row.expiresAtEpoch <= epoch(nowEpoch)) {
      throw new Error("Site session grant is revoked or expired");
    }
    // A deletion tombstone is a read barrier as well as a write fence. Read it
    // after the site row so a deletion racing with this read fails closed.
    const marker = await this.db.send(new GetCommand({ TableName: this.deletionTable,
      Key: { pk: row.pk, sk: "DELETED" }, ConsistentRead: true }));
    if (marker.Item) throw new Error("Site session grant is revoked or expired");
    return row;
  }

  /** The GSI is a bounded discovery hint only. Every returned pointer needs a
   * strongly consistent read before lifecycle action. */
  async listDue(state: "ACTIVE" | "REVOKED", nowEpoch: number,
    limit = 25, cursor?: SiteSessionDueCursor): Promise<{
      rows: HostedSiteSessionRow[]; cursor?: SiteSessionDueCursor }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
      throw new Error("Invalid site session sweep limit");
    }
    const start = cursor ? dueCursorSchema.parse(cursor) : undefined;
    if (start && start.lifecycleState !== state) throw new Error("Invalid site session sweep cursor");
    const result = await this.db.send(new QueryCommand({ TableName: this.table,
      IndexName: "LifecycleDueIndex",
      KeyConditionExpression: "lifecycleState=:state AND lifecycleDueEpoch<=:now",
      ExpressionAttributeValues: { ":state": state, ":now": epoch(nowEpoch) },
      Limit: limit, ...(start ? { ExclusiveStartKey: start } : {}) }));
    const rows = (result.Items ?? []).map(item => rowSchema.parse(item));
    for (const row of rows) {
      // The GSI can temporarily return an older projection after revocation.
      // Identity must be sound; the sweep re-reads the base row consistently.
      if (row.pk !== key(row.candidateId, row.siteHost).pk
        || row.sk !== key(row.candidateId, row.siteHost).sk) {
        throw new Error("Site session due index is invalid");
      }
    }
    const next = result.LastEvaluatedKey
      ? dueCursorSchema.parse(result.LastEvaluatedKey) : undefined;
    if (next && next.lifecycleState !== state) throw new Error("Site session due cursor is invalid");
    return { rows, ...(next ? { cursor: next } : {}) };
  }

  async readSweepCursor(state: "ACTIVE" | "REVOKED"): Promise<{
    version: number; cursor?: SiteSessionDueCursor }> {
    const lookup = sweepCursorKey(state);
    const item = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: lookup, ConsistentRead: true }))).Item;
    if (!item) return { version: 0 };
    const row = sweepCursorRowSchema.parse(item);
    if (row.pk !== lookup.pk || row.sk !== lookup.sk
      || (row.cursor && row.cursor.lifecycleState !== state)) {
      throw new Error("Site session sweep cursor row is invalid");
    }
    return { version: row.version, ...(row.cursor ? { cursor: row.cursor } : {}) };
  }

  /** CAS advance is committed before processing the fetched rows. A failed
   * purge therefore cannot pin every later job seeker behind that row. */
  async advanceSweepCursor(state: "ACTIVE" | "REVOKED", priorVersion: number,
    cursor: SiteSessionDueCursor | undefined, nowEpoch: number): Promise<void> {
    if (!Number.isSafeInteger(priorVersion) || priorVersion < 0 || priorVersion >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Site session sweep cursor version is invalid");
    }
    const next = cursor ? dueCursorSchema.parse(cursor) : undefined;
    if (next && next.lifecycleState !== state) throw new Error("Invalid site session sweep cursor");
    await this.db.send(new UpdateCommand({ TableName: this.table,
      Key: sweepCursorKey(state),
      UpdateExpression: next
        ? "SET #version=:next, cursor=:cursor, updatedAtEpoch=:now"
        : "SET #version=:next, updatedAtEpoch=:now REMOVE cursor",
      ConditionExpression: priorVersion === 0 ? "attribute_not_exists(pk)"
        : "#version=:prior",
      ExpressionAttributeNames: { "#version": "version" },
      ExpressionAttributeValues: { ":next": priorVersion + 1,
        ":now": epoch(nowEpoch), ...(priorVersion ? { ":prior": priorVersion } : {}),
        ...(next ? { ":cursor": next } : {}) } }));
  }
}

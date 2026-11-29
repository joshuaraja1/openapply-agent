import { randomUUID } from "node:crypto";
import { GetCommand, PutCommand, UpdateCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { canonicalSiteHost } from "./hosted-site-session.js";
import { parseSiteCaptureNonce, parseSiteCapturePublicKey } from "./site-capture-attestation.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);
const rowSchema = z.strictObject({ pk: z.string(), sk: z.string(),
  candidateId: uuid, handoffId: uuid, siteHost: z.string(),
  state: z.enum(["pending", "consented", "saving", "saved"]), createdAtEpoch: z.number().int().positive(),
  expiresAtEpoch: z.number().int().positive(), ttlEpoch: z.number().int().positive(),
  ownerTaskArn: taskArn.optional(), capturePublicKey: z.string().optional(),
  captureNonce: z.string().optional(), consentedAtEpoch: z.number().int().positive().optional(),
  artifactId: uuid.optional(), savedAtEpoch: z.number().int().positive().optional() });
export type SiteConnectIntent = z.infer<typeof rowSchema>;

function key(candidateId: string, handoffId: string) {
  return { pk: `CANDIDATE#${uuid.parse(candidateId)}`, sk: `CONNECT#${uuid.parse(handoffId)}` };
}

/** Account-side, short-lived handoff intent. A URL UUID alone authorizes
 * nothing: every read/write also requires the authenticated candidate ID.
 * No browser state, password or cookie is stored in this row. */
export class DynamoSiteConnectIntents {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string) {
    if (table !== "openapply-staging-site-sessions") throw new Error("Invalid site session table");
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

  async read(candidateId: string, handoffId: string): Promise<SiteConnectIntent | null> {
    const lookup = key(candidateId, handoffId);
    const raw = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: lookup, ConsistentRead: true }))).Item;
    if (!raw) return null;
    const row = rowSchema.parse(raw);
    if (row.pk !== lookup.pk || row.sk !== lookup.sk || row.candidateId !== candidateId
      || row.handoffId !== handoffId || canonicalSiteHost(row.siteHost) !== row.siteHost
      || row.expiresAtEpoch <= row.createdAtEpoch
      || row.expiresAtEpoch - row.createdAtEpoch !== 600
      || row.ttlEpoch < row.expiresAtEpoch
      || (row.state === "pending" && (row.consentedAtEpoch !== undefined || row.artifactId !== undefined))
      || (!!row.ownerTaskArn !== !!row.capturePublicKey
        || !!row.ownerTaskArn !== !!row.captureNonce)
      || (row.capturePublicKey !== undefined
        && parseSiteCapturePublicKey(row.capturePublicKey) !== row.capturePublicKey)
      || (row.captureNonce !== undefined
        && parseSiteCaptureNonce(row.captureNonce) !== row.captureNonce)
      || (row.state !== "pending" && (!row.ownerTaskArn || row.consentedAtEpoch === undefined))
      || ((row.state === "consented" || row.state === "saving" || row.state === "saved")
        && (row.consentedAtEpoch === undefined
        || row.consentedAtEpoch < row.createdAtEpoch
        || row.consentedAtEpoch >= row.expiresAtEpoch))
      || ((row.state === "saving" || row.state === "saved") && !row.artifactId)
      || (row.state === "consented" && row.artifactId !== undefined)
      || (row.state === "saved" && !row.savedAtEpoch)
      || (row.state !== "saved" && row.savedAtEpoch !== undefined)) {
      throw new Error("Site connection intent is invalid");
    }
    return row;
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
      UpdateExpression: "SET #state=:saving, artifactId=:artifact",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff AND siteHost=:host "
        + "AND #state=:consented AND attribute_exists(ownerTaskArn) "
        + "AND attribute_exists(capturePublicKey) AND attribute_exists(captureNonce) "
        + "AND attribute_not_exists(artifactId) AND expiresAtEpoch>:now",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":host": canonicalSiteHost(siteHost), ":consented": "consented",
        ":saving": "saving", ":artifact": artifactId, ":now": nowEpoch } }));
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
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<void> {
    const lookup = key(candidateId, handoffId);
    uuid.parse(artifactId);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:saved, savedAtEpoch=:now",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND #state=:saving AND artifactId=:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":saving": "saving", ":saved": "saved", ":artifact": artifactId, ":now": nowEpoch } }));
  }

  /** Call only after all S3 object versions have been purged. */
  async abortSave(candidateId: string, handoffId: string, artifactId: string): Promise<void> {
    const lookup = key(candidateId, handoffId);
    uuid.parse(artifactId);
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:consented REMOVE artifactId",
      ConditionExpression: "candidateId=:candidate AND handoffId=:handoff "
        + "AND #state=:saving AND artifactId=:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId,
        ":saving": "saving", ":consented": "consented", ":artifact": artifactId } }));
  }
}

import { GetCommand, PutCommand, UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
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
});
export type HostedSiteSessionRow = z.infer<typeof rowSchema>;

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
    private readonly table: string) {
    if (table !== "openapply-staging-site-sessions") {
      throw new Error("Invalid site session registry table");
    }
  }

  async read(candidateId: string, siteHost: string): Promise<HostedSiteSessionRow | null> {
    const lookup = key(candidateId, siteHost);
    const item = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: lookup, ConsistentRead: true }))).Item;
    if (!item) return null;
    const row = rowSchema.parse(item);
    if (row.pk !== lookup.pk || row.sk !== lookup.sk || row.candidateId !== candidateId
      || row.siteHost !== siteHost || (row.state === "active" && (row.revokedAtEpoch
        || row.purgeComplete || row.ttlEpoch))) {
      throw new Error("Site session registry identity is invalid");
    }
    return row;
  }

  /** First activation only. Upload an encrypted, create-only object first;
   * on a failed conditional write the trusted service must purge the orphan. */
  async activateFirst(candidateId: string, siteHost: string, artifactId: string,
    nowEpoch: number, expiresAtEpoch: number): Promise<void> {
    const lookup = key(candidateId, siteHost);
    uuid.parse(artifactId);
    if (epoch(expiresAtEpoch) <= epoch(nowEpoch) || expiresAtEpoch - nowEpoch > 30 * 86400) {
      throw new Error("Site session expiration is invalid");
    }
    await this.db.send(new PutCommand({ TableName: this.table,
      Item: { ...lookup, candidateId, siteHost, artifactId, revision: 1,
        state: "active", createdAtEpoch: nowEpoch, expiresAtEpoch },
      ConditionExpression: "attribute_not_exists(pk) AND attribute_not_exists(sk)" }));
  }

  /** A reconnect is permitted only after old browser tasks stopped and every
   * version of the revoked encrypted object was purged. */
  async activateAfterPurge(candidateId: string, siteHost: string, priorRevision: number,
    artifactId: string, nowEpoch: number, expiresAtEpoch: number): Promise<void> {
    const lookup = key(candidateId, siteHost);
    uuid.parse(artifactId);
    if (!Number.isSafeInteger(priorRevision) || priorRevision < 1
      || epoch(expiresAtEpoch) <= epoch(nowEpoch)
      || expiresAtEpoch - nowEpoch > 30 * 86400) {
      throw new Error("Site session reconnect is invalid");
    }
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET artifactId=:artifact, revision=:next, #state=:active, "
        + "expiresAtEpoch=:expires, createdAtEpoch=:now REMOVE revokedAtEpoch, purgeComplete, ttlEpoch",
      ConditionExpression: "candidateId=:candidate AND siteHost=:host AND revision=:prior "
        + "AND #state=:revoked AND purgeComplete=:yes AND artifactId<>:artifact",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":host": siteHost,
        ":prior": priorRevision, ":next": priorRevision + 1, ":artifact": artifactId,
        ":active": "active", ":revoked": "revoked", ":yes": true,
        ":expires": expiresAtEpoch, ":now": nowEpoch } }));
  }

  /** Revocation is the first durable step, before task stop or S3 purge. */
  async revoke(candidateId: string, siteHost: string, revision: number,
    artifactId: string, nowEpoch: number): Promise<void> {
    const lookup = key(candidateId, siteHost);
    uuid.parse(artifactId);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid session revision");
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: lookup,
      UpdateExpression: "SET #state=:revoked, revokedAtEpoch=:now, purgeComplete=:no",
      ConditionExpression: "candidateId=:candidate AND siteHost=:host AND revision=:revision "
        + "AND artifactId=:artifact AND #state=:active",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":host": siteHost,
        ":revision": revision, ":artifact": artifactId, ":active": "active",
        ":revoked": "revoked", ":no": false, ":now": epoch(nowEpoch) } }));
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
      UpdateExpression: "SET purgeComplete=:yes, ttlEpoch=:ttl",
      ConditionExpression: "candidateId=:candidate AND siteHost=:host AND revision=:revision "
        + "AND artifactId=:artifact AND #state=:revoked AND purgeComplete=:no",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":candidate": candidateId, ":host": siteHost,
        ":revision": revision, ":artifact": artifactId, ":revoked": "revoked",
        ":no": false, ":yes": true, ":ttl": now + 90 * 86400 } }));
  }

  async requireActive(candidateId: string, siteHost: string, artifactId: string,
    revision: number, nowEpoch: number): Promise<HostedSiteSessionRow> {
    const row = await this.read(candidateId, siteHost);
    if (!row || row.state !== "active" || row.artifactId !== artifactId
      || row.revision !== revision || row.expiresAtEpoch <= epoch(nowEpoch)) {
      throw new Error("Site session grant is revoked or expired");
    }
    return row;
  }
}

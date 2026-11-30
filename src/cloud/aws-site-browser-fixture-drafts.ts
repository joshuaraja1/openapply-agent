import { createHash } from "node:crypto";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { SiteConnectIntent } from "./aws-site-connect-intent.js";

export const fixtureSiteHost = "site-browser-fixture.example.test";
const uuid = z.uuid().refine(value => value === value.toLowerCase());
const fixtureText = z.string().min(1).max(1024).refine(value => !/[\u0000-\u001f\u007f]/u.test(value));
const checkpointSchema = z.strictObject({
  pk: z.string(), sk: z.string(), candidateId: uuid, originalId: uuid,
  replacementId: uuid, originalTask: z.string().max(256), value: fixtureText,
  expiresAtEpoch: z.number().int(), ttlEpoch: z.number().int(),
});

function replacementId(originalId: string): string {
  const raw = createHash("sha256").update("openapply-fictional-browser-draft-v1\0" + uuid.parse(originalId)).digest("hex");
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-8${raw.slice(17, 20)}-${raw.slice(20, 32)}`;
}

export class AwsSiteBrowserFixtureDrafts {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, private readonly ledger: string) {}

  async read(candidateId: string, handoffId: string, now: number) {
    const key = { pk: "CANDIDATE#" + uuid.parse(candidateId), sk: "FIXTURE_DRAFT#" + uuid.parse(handoffId) };
    const raw = (await this.db.send(new GetCommand({ TableName: this.table, Key: key, ConsistentRead: true }))).Item;
    if (!raw) return undefined;
    const row = checkpointSchema.parse(raw);
    if (row.pk !== key.pk || row.sk !== key.sk || row.candidateId !== candidateId
      || row.replacementId !== handoffId || replacementId(row.originalId) !== handoffId
      || row.expiresAtEpoch <= now || row.ttlEpoch < row.expiresAtEpoch) {
      throw new Error("Fictional draft checkpoint is unavailable");
    }
    return row;
  }

  readForSave(candidateId: string, originalId: string, now: number) {
    return this.read(candidateId, replacementId(originalId), now);
  }

  async save(intent: SiteConnectIntent, valueInput: string, now: number) {
    if (intent.siteHost !== fixtureSiteHost || !intent.ownerTaskArn || !intent.captureNonce
      || !intent.capturePublicKey || !intent.ownerRelayFingerprint || !intent.ownerRelayCertificate
      || intent.state !== "pending" || intent.expiresAtEpoch <= now) throw new Error("Fictional browser is unavailable");
    const value = fixtureText.parse(valueInput);
    const nextId = replacementId(intent.handoffId);
    const pk = "CANDIDATE#" + uuid.parse(intent.candidateId);
    const checkpoint = checkpointSchema.parse({ pk, sk: "FIXTURE_DRAFT#" + nextId,
      candidateId: intent.candidateId, originalId: intent.handoffId, replacementId: nextId,
      originalTask: intent.ownerTaskArn, value, expiresAtEpoch: now + 600, ttlEpoch: now + 600 });
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.ledger, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Update: { TableName: this.table, Key: { pk, sk: "CONNECT#" + intent.handoffId },
        UpdateExpression: "SET #state=:consented, consentedAtEpoch=:now",
        ConditionExpression: "candidateId=:candidate AND handoffId=:original AND siteHost=:site AND "
          + "#state=:pending AND expiresAtEpoch>:now AND ownerTaskArn=:task AND "
          + "captureNonce=:nonce AND capturePublicKey=:key AND ownerRelayFingerprint=:fingerprint",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": intent.candidateId, ":original": intent.handoffId,
          ":site": fixtureSiteHost, ":pending": "pending", ":consented": "consented", ":now": now,
          ":task": intent.ownerTaskArn, ":nonce": intent.captureNonce, ":key": intent.capturePublicKey,
          ":fingerprint": intent.ownerRelayFingerprint } } },
      { Put: { TableName: this.table, Item: { pk, sk: "CONNECT#" + nextId, candidateId: intent.candidateId,
        handoffId: nextId, siteHost: fixtureSiteHost, state: "pending", createdAtEpoch: now,
        expiresAtEpoch: now + 600, ttlEpoch: now + 86400 }, ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName: this.table, Item: checkpoint, ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
    return checkpoint;
  }
}

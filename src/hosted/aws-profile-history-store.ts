import { createHash } from "node:crypto";
import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { ProfileHistoryPage } from "./profile-history-http.js";
import type { ProfileCursorCodec } from "./profile-history-cursor.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());

/** Key based pagination deliberately makes no claim of newest first. */
export class DynamoProfileHistoryStore {
  constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string,
    private readonly cursors: ProfileCursorCodec) {
    if (!table.trim()) throw new Error("Run ledger table is required");
  }

  async list(candidateId: string, subjectId: string, cursor?: string): Promise<ProfileHistoryPage> {
    const id = uuid.parse(candidateId);
    const pk = `CANDIDATE#${id}`;
    const deleted = async () => (await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk: "DELETED" }, ConsistentRead: true }))).Item;
    if (await deleted()) return { profiles: [], nextCursor: null };
    const startId = cursor ? await this.cursors.decode(id, subjectId, cursor) : undefined;
    const query = await this.db.send(new QueryCommand({ TableName: this.table,
      KeyConditionExpression: "pk=:pk AND begins_with(sk,:prefix)",
      ExpressionAttributeValues: { ":pk": pk, ":prefix": "PROFILE#" },
      ConsistentRead: true, Limit: 20,
      ...(startId ? { ExclusiveStartKey: { pk, sk: `PROFILE#${startId}` } } : {}),
    }));
    const profiles: ProfileHistoryPage["profiles"] = [];
    for (const raw of query.Items ?? []) {
      const artifactId = uuid.parse(raw.artifactId);
      if (raw.pk !== pk || raw.sk !== `PROFILE#${artifactId}` || raw.candidateId !== id
        || raw.subjectId !== subjectId || !["pending", "verified"].includes(raw.status)) {
        throw new Error("Profile marker identity mismatch");
      }
      if (raw.status === "verified") {
        if (raw.applicationProfileReady !== undefined && typeof raw.applicationProfileReady !== "boolean") {
          throw new Error("Invalid application readiness marker");
        }
        const verifiedAtEpoch = raw.verifiedAtEpoch ?? null;
        if (verifiedAtEpoch !== null && (!Number.isSafeInteger(verifiedAtEpoch) || verifiedAtEpoch < 0)) {
          throw new Error("Invalid profile verification time");
        }
        const versionId = createHash("sha256").update(`openapply:profile-version:${artifactId}`)
          .digest("hex").slice(0, 16);
        profiles.push({ versionId, applicationProfileReady: raw.applicationProfileReady === true,
          verifiedAtEpoch });
      }
    }
    const last = query.LastEvaluatedKey;
    if (last && (last.pk !== pk || typeof last.sk !== "string"
      || !/^PROFILE#[a-f0-9-]+$/.test(last.sk) || !uuid.safeParse(last.sk.slice(8)).success)) {
      throw new Error("Invalid profile cursor");
    }
    if (await deleted()) return { profiles: [], nextCursor: null };
    return { profiles, nextCursor: last
      ? await this.cursors.encode(id, subjectId, last.sk.slice(8)) : null };
  }
}

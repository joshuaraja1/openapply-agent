import { QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { hostedEntitlementSchema, hostedEntitlementStorageKey,
  type HostedEntitlement } from "./entitlement.js";

export interface CanonicalEntitlementRow {
  pk: string;
  sk: string;
  record: HostedEntitlement;
}

/** Narrow read of the reconciler's trusted entitlement table. */
export class DynamoCandidatePlanStatus {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly tableName: string) {
    if (!tableName.trim()) throw new Error("Entitlement table is required");
  }

  async loadEntitlements(subjectId: string): Promise<readonly unknown[]> {
    const records: unknown[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(new QueryCommand({ TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: { ":pk": `SUBJECT#${subjectId}`, ":prefix": "ENTITLEMENT#" },
        ConsistentRead: true, Limit: 50,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}) }));
      for (const item of page.Items ?? []) {
        if (item.pk !== `SUBJECT#${subjectId}` || typeof item.sk !== "string"
          || !item.sk.startsWith("ENTITLEMENT#")) throw new Error("Invalid entitlement row");
        const record = hostedEntitlementSchema.parse(item.record);
        if (record.subjectId !== subjectId) throw new Error("Entitlement subject mismatch");
        records.push(record);
        if (records.length > 200) throw new Error("Too many entitlement records");
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return records;
  }

  /** Capture authorization needs the exact row, not only its record, so its
   * one-send transaction can condition-check this same trusted entitlement.
   * Legacy or duplicated sort keys are rejected rather than mapped to access. */
  async loadCanonicalEntitlementRows(subjectId: string): Promise<readonly CanonicalEntitlementRow[]> {
    const rows: CanonicalEntitlementRow[] = [];
    const seen = new Set<string>();
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(new QueryCommand({ TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: { ":pk": `SUBJECT#${subjectId}`, ":prefix": "ENTITLEMENT#" },
        ConsistentRead: true, Limit: 50,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}) }));
      for (const item of page.Items ?? []) {
        if (item.pk !== `SUBJECT#${subjectId}` || typeof item.sk !== "string") {
          throw new Error("Invalid entitlement row");
        }
        const record = hostedEntitlementSchema.parse(item.record);
        if (record.subjectId !== subjectId || item.sk !== hostedEntitlementStorageKey(record)
          || seen.has(item.sk)) throw new Error("Noncanonical entitlement row");
        seen.add(item.sk);
        rows.push({ pk: item.pk, sk: item.sk, record });
        if (rows.length > 200) throw new Error("Too many entitlement records");
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return rows;
  }
}

import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { hostedEntitlementSchema, hostedEntitlementStorageKey,
  type HostedEntitlement } from "./entitlement.js";
import { entitlementStateKey, entitlementStateSchema } from "./entitlement-state.js";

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

  /** A paginated query is not an atomic snapshot. Read the reconciler revision
   * before and after it so a paid replacement during pagination fails closed. */
  async loadStablePaidRows(subjectId: string): Promise<{
    revision: string; rows: readonly CanonicalEntitlementRow[] } | null> {
    const state = async () => entitlementStateSchema.safeParse((await this.db.send(
      new GetCommand({ TableName: this.tableName,
        Key: { pk: `SUBJECT#${subjectId}`, sk: entitlementStateKey },
        ConsistentRead: true }))).Item);
    const before = await state();
    if (!before.success || before.data.pk !== `SUBJECT#${subjectId}`) return null;
    const rows = await this.loadCanonicalEntitlementRows(subjectId);
    const after = await state();
    if (!after.success || after.data.pk !== before.data.pk
      || after.data.revision !== before.data.revision) return null;
    return { revision: before.data.revision, rows };
  }
}

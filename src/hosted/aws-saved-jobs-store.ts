import { BatchGetCommand, GetCommand, QueryCommand, TransactWriteCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createHash } from "node:crypto";
import { z } from "zod";
import { officialJobKey } from "../cloud/durable-journal.js";
import { officialSourceForLead } from "../browser/verify-official.js";
import type { OfficialLeadRow } from "../cloud/official-lead-sync.js";
import type { SavedJobsPage, SavedJobsStore } from "./saved-jobs.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const rowSchema = z.object({ pk: z.string(), sk: z.string(), candidateId: uuid,
  subjectId: z.string().min(1).max(160), leadId: uuid,
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  sourceKey: z.string().startsWith("SOURCE#"),
  leadSnapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(["saved", "dismissed"]),
  title: z.string().min(1).max(300), company: z.string().min(1).max(300),
  location: z.string().nullable(), provider: z.string().min(1).max(30),
  canonicalUrl: z.url(), updatedAt: z.string().datetime() });

function canonicalDocument(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalDocument);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, canonicalDocument(item)]));
  }
  return value;
}

export function officialLeadSnapshotHash(lead: OfficialLeadRow): string {
  return createHash("sha256").update(JSON.stringify(canonicalDocument([
    lead.job, lead.provenance, lead.verifiedAt, lead.verifiedAtEpoch, lead.expiresAt,
  ]))).digest("hex");
}

function currentOfficialLead(lead: OfficialLeadRow | undefined, row: z.infer<typeof rowSchema>,
  now: Date): boolean {
  if (!lead || lead.pk !== `LEAD#${row.leadId}` || lead.sk !== "VERIFIED"
    || lead.status !== "open" || lead.leadId !== row.leadId
    || lead.expiresAt <= Math.floor(now.getTime() / 1000)
    || lead.verifiedAtEpoch > now.getTime()
    || lead.jobKey !== row.jobKey || lead.jobKey !== officialJobKey(lead.job)
    || lead.sourceKey !== row.sourceKey
    || officialLeadSnapshotHash(lead) !== row.leadSnapshotHash
    || lead.embeddedApplicationUrl !== undefined
    || lead.provenance.kind !== "official-ats-api"
    || lead.provenance.provider !== lead.job.provider
    || lead.canonicalUrl !== row.canonicalUrl) return false;
  const url = new URL(lead.canonicalUrl);
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const path = url.pathname.split("/").filter(Boolean);
  if (["apply", "application"].includes(path.at(-1)?.toLowerCase() ?? "")) {
    path.pop(); url.pathname = `/${path.join("/")}`;
  }
  const official = officialSourceForLead(url.href);
  if (!official || official.source.provider !== lead.job.provider
    || official.postingId.toLowerCase() !== lead.job.requisitionId.toLowerCase()) return false;
  const employer = official.source.provider === "greenhouse" ? official.source.boardToken
    : official.source.provider === "ashby" ? official.source.boardName
    : official.source.provider === "lever" ? official.source.site
    : official.source.companyIdentifier;
  return employer.toLowerCase() === lead.job.employerId.toLowerCase();
}

/** Uses the job seeker's candidate partition for choices and a conditional
 * official-lead check in the same transaction that writes a choice. */
export class AwsSavedJobsStore implements SavedJobsStore {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string) {}

  async dismissedLeadIds(candidateId: string, subjectId: string,
    leadIds: string[]): Promise<Set<string>> {
    const id = uuid.parse(candidateId);
    const pk = `CANDIDATE#${id}`;
    if (leadIds.length > 200) throw new Error("Too many official leads");
    const deleted = async () => (await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk: "DELETED" }, ConsistentRead: true }))).Item;
    if (await deleted()) throw new Error("Account deleted");
    const dismissed = new Set<string>();
    const ids = [...new Set(leadIds.map(value => uuid.parse(value)))];
    for (let offset = 0; offset < ids.length; offset += 100) {
      const result = await this.db.send(new BatchGetCommand({ RequestItems: {
        [this.table]: { Keys: ids.slice(offset, offset + 100).map(leadId => ({
          pk, sk: `JOB_CHOICE#${leadId}` })), ConsistentRead: true },
      } }));
      if (Object.values(result.UnprocessedKeys ?? {}).some(value => value?.Keys?.length)) {
        throw new Error("Saved job read was incomplete");
      }
      for (const raw of result.Responses?.[this.table] ?? []) {
        const row = rowSchema.parse(raw);
        if (row.pk !== pk || row.sk !== `JOB_CHOICE#${row.leadId}`
          || row.candidateId !== id || row.subjectId !== subjectId
          || !ids.includes(row.leadId)) throw new Error("Saved job identity mismatch");
        if (row.state === "dismissed") dismissed.add(row.leadId);
      }
    }
    if (await deleted()) throw new Error("Account deleted");
    return dismissed;
  }

  async choose(candidateId: string, subjectId: string, lead: OfficialLeadRow,
    action: "save" | "dismiss", now: Date): Promise<void> {
    const id = uuid.parse(candidateId);
    const leadId = uuid.parse(lead.leadId);
    const pk = `CANDIDATE#${id}`;
    const row = rowSchema.parse({ pk, sk: `JOB_CHOICE#${leadId}`,
      candidateId: id, subjectId, leadId, jobKey: lead.jobKey,
      sourceKey: lead.sourceKey, leadSnapshotHash: officialLeadSnapshotHash(lead),
      state: action === "save" ? "saved" : "dismissed",
      title: lead.provenance.title, company: lead.provenance.company,
      location: lead.provenance.location, provider: lead.job.provider,
      canonicalUrl: lead.canonicalUrl, updatedAt: now.toISOString() });
    if (!currentOfficialLead(lead, row, now)) throw new Error("Official lead is unavailable");
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table,
        Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" },
        ConditionExpression: "#status = :open AND leadId = :leadId AND expiresAt > :now"
          + " AND expiresAt = :expiry AND verifiedAtEpoch = :verifiedEpoch"
          + " AND verifiedAt = :verifiedAt AND sourceKey = :source"
          + " AND jobKey = :job AND canonicalUrl = :url AND #job = :jobIdentity"
          + " AND attribute_not_exists(embeddedApplicationUrl)"
          + " AND provenance = :provenance",
        ExpressionAttributeNames: { "#status": "status", "#job": "job" },
        ExpressionAttributeValues: { ":open": "open",
          ":leadId": leadId, ":now": Math.floor(now.getTime() / 1000),
          ":expiry": lead.expiresAt, ":verifiedEpoch": lead.verifiedAtEpoch,
          ":verifiedAt": lead.verifiedAt, ":source": row.sourceKey,
          ":job": row.jobKey, ":url": row.canonicalUrl,
          ":jobIdentity": lead.job, ":provenance": lead.provenance } } },
      { Put: { TableName: this.table, Item: row } },
    ] }));
  }

  async dismissExisting(candidateId: string, subjectId: string, leadId: string,
    now: Date): Promise<boolean> {
    const id = uuid.parse(candidateId);
    const lead = uuid.parse(leadId);
    const pk = `CANDIDATE#${id}`;
    const deleted = await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk: "DELETED" }, ConsistentRead: true }));
    if (deleted.Item) throw new Error("Account deleted");
    const key = { pk, sk: `JOB_CHOICE#${lead}` };
    const found = await this.db.send(new GetCommand({ TableName: this.table,
      Key: key, ConsistentRead: true }));
    if (!found.Item) return false;
    const row = rowSchema.parse(found.Item);
    if (row.pk !== pk || row.sk !== key.sk || row.candidateId !== id
      || row.subjectId !== subjectId || row.leadId !== lead) {
      throw new Error("Saved job identity mismatch");
    }
    if (row.state === "dismissed") return true;
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Update: { TableName: this.table, Key: key,
        UpdateExpression: "SET #state=:dismissed, updatedAt=:time",
        ConditionExpression: "candidateId=:candidate AND subjectId=:subject AND #state=:saved",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":dismissed": "dismissed", ":time": now.toISOString(),
          ":candidate": id, ":subject": subjectId, ":saved": "saved" } } },
    ] }));
    return true;
  }

  async list(candidateId: string, subjectId: string, cursor?: string,
    now = new Date()): Promise<SavedJobsPage> {
    const id = uuid.parse(candidateId);
    const pk = `CANDIDATE#${id}`;
    const deleted = async () => (await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk: "DELETED" }, ConsistentRead: true }))).Item;
    if (await deleted()) return { jobs: [], nextCursor: null };
    const saved: z.infer<typeof rowSchema>[] = [];
    let position: Record<string, unknown> | undefined = cursor
      ? { pk, sk: `JOB_CHOICE#${uuid.parse(cursor)}` } : undefined;
    let exhausted = false;
    for (let page = 0; page < 10 && saved.length < 21; page++) {
      const query = await this.db.send(new QueryCommand({ TableName: this.table,
        KeyConditionExpression: "pk=:pk AND begins_with(sk,:prefix)",
        ExpressionAttributeValues: { ":pk": pk, ":prefix": "JOB_CHOICE#" },
        ConsistentRead: true, Limit: 25,
        ...(position ? { ExclusiveStartKey: position } : {}) }));
      for (const raw of query.Items ?? []) {
        const parsed = rowSchema.parse(raw);
        if (parsed.pk !== pk || parsed.sk !== `JOB_CHOICE#${parsed.leadId}`
          || parsed.candidateId !== id || parsed.subjectId !== subjectId) {
          throw new Error("Saved job identity mismatch");
        }
        if (parsed.state === "saved") saved.push(parsed);
        if (saved.length === 21) break;
      }
      const last = query.LastEvaluatedKey;
      if (!last) { exhausted = true; break; }
      if (last.pk !== pk || typeof last.sk !== "string"
        || !last.sk.startsWith("JOB_CHOICE#")) throw new Error("Invalid saved job cursor");
      position = last;
    }
    if (!exhausted && saved.length < 21) throw new Error("Saved job scan bound exceeded");
    const visible = saved.slice(0, 20);
    const jobs = await Promise.all(visible.map(async row => {
      const result = await this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk: `LEAD#${row.leadId}`, sk: "VERIFIED" }, ConsistentRead: true }));
      const live = currentOfficialLead(result.Item as OfficialLeadRow | undefined, row, now);
      return { leadId: row.leadId, title: row.title, company: row.company,
        location: row.location, provider: row.provider,
        officialUrl: live ? row.canonicalUrl : null, available: live };
    }));
    if (await deleted()) return { jobs: [], nextCursor: null };
    return { jobs, nextCursor: saved.length > 20 ? visible[19]!.leadId : null };
  }
}

import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { DynamoApplicationDispatchStore } from "../cloud/aws-durable-dispatch.js";
import { DurableApplicationJournal, officialJobKey, runConsentKey } from "../cloud/durable-journal.js";
import { officialSourceForLead } from "../browser/verify-official.js";
import type { ApplicationBoardItem, ApplicationBoardPage } from "./application-board-http.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const part = z.string().trim().min(1).max(200);
const runSchema = z.object({ pk: z.string(), sk: z.string(), candidateId: uuid,
  runId: uuid, subjectId: z.string().min(1).max(160), leadId: uuid,
  createdAt: z.string().datetime(), jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  job: z.object({ provider: part, employerId: part, requisitionId: part }) });

/** Pages by immutable run key. The page is intentionally not described as
 * recency ordered: run IDs are random, so a createdAt index is future work. */
export class DynamoApplicationBoardStore {
  private readonly dispatch: DynamoApplicationDispatchStore;
  private readonly journal: DurableApplicationJournal;

  constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {
    this.dispatch = new DynamoApplicationDispatchStore(db, table);
    this.journal = new DurableApplicationJournal(db, table);
  }

  async list(candidateId: string, subjectId: string, cursor?: string): Promise<ApplicationBoardPage> {
    const id = uuid.parse(candidateId);
    const pk = `CANDIDATE#${id}`;
    const deleted = async () => (await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk: "DELETED" }, ConsistentRead: true }))).Item;
    if (await deleted()) return { applications: [], nextCursor: null };
    const runRows: Record<string, unknown>[] = [];
    let position: Record<string, unknown> | undefined = cursor
      ? { pk, sk: `RUN#${uuid.parse(cursor)}` } : undefined;
    let exhausted = false;
    // Receipt and other run-local rows share the RUN# prefix. Read ahead for
    // one additional actual run so the client never receives a false last page.
    for (let page = 0; page < 10 && runRows.length < 21; page++) {
      const query = await this.db.send(new QueryCommand({ TableName: this.table,
        KeyConditionExpression: "pk=:pk AND begins_with(sk,:prefix)",
        ExpressionAttributeValues: { ":pk": pk, ":prefix": "RUN#" },
        ConsistentRead: true, Limit: 25,
        ...(position ? { ExclusiveStartKey: position } : {}) }));
      for (const raw of query.Items ?? []) {
        if (typeof raw.sk === "string" && /^RUN#[a-f0-9-]+$/.test(raw.sk)
          && uuid.safeParse(raw.sk.slice(4)).success) runRows.push(raw);
        if (runRows.length === 21) break;
      }
      const last = query.LastEvaluatedKey;
      if (!last) { exhausted = true; break; }
      if (last.pk !== pk || typeof last.sk !== "string" || !last.sk.startsWith("RUN#")) {
        throw new Error("Invalid application query cursor");
      }
      position = last;
    }
    if (!exhausted && runRows.length < 21) throw new Error("Application page scan bound exceeded");
    const visibleRuns = runRows.slice(0, 20);
    const applications = await Promise.all(visibleRuns.map(async raw => {
      const run = runSchema.parse(raw);
      if (run.pk !== pk || run.sk !== `RUN#${run.runId}` || run.candidateId !== id
        || run.subjectId !== subjectId || run.jobKey !== officialJobKey(run.job)) {
        throw new Error("Application run identity mismatch");
      }
      const [dispatch, submission, consent, lead] = await Promise.all([
        this.dispatch.read(id, run.runId),
        this.journal.readSubmission(id, run.job),
        this.db.send(new GetCommand({ TableName: this.table,
          Key: { pk, sk: runConsentKey(run.runId) }, ConsistentRead: true })),
        this.db.send(new GetCommand({ TableName: this.table,
          Key: { pk: `LEAD#${run.leadId}`, sk: "VERIFIED" }, ConsistentRead: true })),
      ]);
      let state: ApplicationBoardItem["state"] = dispatch?.state ?? "created";
      if (submission.runId === run.runId && submission.status === "confirmed") state = "confirmed";
      else if (submission.runId === run.runId && submission.status === "needs_reconciliation") {
        state = "needs_reconciliation";
      } else if (consent.Item?.state !== "granted") state = "permission_unavailable";
      const result: ApplicationBoardItem = { runId: run.runId,
        createdAt: run.createdAt, state };
      const posting = lead.Item;
      if (posting?.jobKey === run.jobKey && typeof posting.canonicalUrl === "string"
        && typeof posting.provenance?.title === "string"
        && typeof posting.provenance?.company === "string") {
        const source = officialSourceForLead(posting.canonicalUrl);
        if (source && source.source.provider === run.job.provider
          && source.source.company.toLowerCase() === run.job.employerId.toLowerCase()
          && source.postingId.toLowerCase() === run.job.requisitionId.toLowerCase()) {
          result.title = posting.provenance.title;
          result.company = posting.provenance.company;
          result.officialUrl = posting.canonicalUrl;
        }
      }
      return result;
    }));
    if (await deleted()) return { applications: [], nextCursor: null };
    const nextCursor = runRows.length > 20
      ? uuid.parse(String(visibleRuns[visibleRuns.length - 1]!.runId)) : null;
    return { applications, nextCursor };
  }
}

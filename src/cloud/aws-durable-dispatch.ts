import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand,
  type DynamoDBDocumentClient, type QueryCommandInput } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { decodeCloudRunEnvelope, encodeCloudRunEnvelope } from "./run-envelope.js";
import { officialJobKey, runConsentKey, type OfficialJobIdentity } from "./durable-journal.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const rowSchema = z.object({ pk: z.string(), sk: z.string(),
  candidateId: uuid, runId: uuid,
  state: z.enum(["pending_queue", "queued", "launched", "preview_complete", "needs_human", "completed", "blocked", "needs_reconciliation"]),
  body: z.string().max(1024), groupId: uuid,
  deduplicationId: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string().datetime(),
});
export type DurableDispatchRecord = z.infer<typeof rowSchema>;

function key(candidateId: string, runId: string) {
  return { pk: `CANDIDATE#${uuid.parse(candidateId)}`,
    sk: `DISPATCH#${uuid.parse(runId)}` };
}

function parseDispatchRow(value: unknown): DurableDispatchRecord {
  const row = rowSchema.parse(value);
  if (row.pk !== `CANDIDATE#${row.candidateId}` || row.sk !== `DISPATCH#${row.runId}`) {
    throw new Error("Dispatch key mismatch");
  }
  const envelope = decodeCloudRunEnvelope(row.body);
  const encoded = encodeCloudRunEnvelope(envelope);
  if (envelope.kind !== "apply" || envelope.candidateId !== row.candidateId
    || envelope.runId !== row.runId || row.groupId !== encoded.groupId
    || row.deduplicationId !== encoded.deduplicationId) {
    throw new Error("Dispatch envelope mismatch");
  }
  return row;
}

/** The dispatch row is the durable hosted queue. Exact key reads avoid
 * receiving another candidate's SQS message or incrementing its DLQ count. */
export class DynamoApplicationDispatchStore {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string) {
    if (table !== "openapply-staging-run-ledger") throw new Error("Invalid dispatch ledger");
  }

  async read(candidateId: string, runId: string): Promise<DurableDispatchRecord | undefined> {
    const expected = key(candidateId, runId);
    const item = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: expected, ConsistentRead: true }))).Item;
    if (!item) return undefined;
    const row = parseDispatchRow(item);
    if (row.pk !== expected.pk || row.sk !== expected.sk) throw new Error("Dispatch key mismatch");
    return row;
  }

  async isPaused(candidateId: string, runId?: string): Promise<boolean> {
    const pk = `CANDIDATE#${uuid.parse(candidateId)}`;
    const result = await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk: "DISPATCH_CONTROL" }, ConsistentRead: true }));
    if (result.Item && result.Item.paused !== false) return true;
    return runId ? this.isRunPaused(candidateId, runId) : false;
  }

  async isRunPaused(candidateId: string, runId: string): Promise<boolean> {
    const pk = `CANDIDATE#${uuid.parse(candidateId)}`;
    const run = await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk: `DISPATCH_CONTROL#${uuid.parse(runId)}` }, ConsistentRead: true }));
    return run.Item !== undefined && run.Item.paused !== false;
  }

  /** Opaque checkpoint metadata for an authenticated review flow. Never
   * return browser state or form answers through the control plane. */
  async readNeedsHumanPointer(candidateId: string, runId: string): Promise<{
    artifactId: string; sha256: string;
  } | undefined> {
    const item = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: key(candidateId, runId), ConsistentRead: true }))).Item;
    if (!item) return undefined;
    const row = parseDispatchRow(item);
    if (row.state !== "needs_human") return undefined;
    const pointer = z.object({ handoffArtifactId: uuid,
      handoffSha256: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(item);
    if (!pointer.success) throw new Error("Handoff pointer is unavailable");
    return { artifactId: pointer.data.handoffArtifactId,
      sha256: pointer.data.handoffSha256 };
  }

  /** Only the reviewed retry named on the terminal source dispatch can use
   * its old checkpoint. The caller must separately verify both run identities
   * and the retry's current lease before issuing a read credential. */
  async readReviewedRetryPointer(candidateId: string, sourceRunId: string,
    retryRunId: string): Promise<{ artifactId: string; sha256: string } | undefined> {
    if (uuid.parse(sourceRunId) === uuid.parse(retryRunId)) return undefined;
    const item = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: key(candidateId, sourceRunId), ConsistentRead: true }))).Item;
    if (!item) return undefined;
    const row = parseDispatchRow(item);
    if (row.state !== "needs_human" || item.reviewedRetryRunId !== retryRunId) return undefined;
    const pointer = z.object({ handoffArtifactId: uuid,
      handoffSha256: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(item);
    if (!pointer.success) throw new Error("Reviewed handoff pointer unavailable");
    return { artifactId: pointer.data.handoffArtifactId,
      sha256: pointer.data.handoffSha256 };
  }

  /** Read only bounded public review metadata for one authenticated seeker.
   * The encrypted browser checkpoint never leaves the artifact vault. */
  async listNeedsHuman(candidateId: string, max = 10): Promise<Array<{
    runId: string; blockerCodes: string[]; createdAt: string;
  }>> {
    const id = uuid.parse(candidateId);
    if (!Number.isInteger(max) || max < 1 || max > 10) throw new Error("Invalid review limit");
    const found: Array<{ runId: string; blockerCodes: string[]; createdAt: string }> = [];
    let cursor: QueryCommandInput["ExclusiveStartKey"];
    do {
      const result = await this.db.send(new QueryCommand({ TableName: this.table,
        IndexName: "gsi1", KeyConditionExpression: "gsi1pk=:pk",
        ExpressionAttributeValues: { ":pk": `HANDOFF#${id}` },
        ScanIndexForward: false, Limit: max - found.length,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}) }));
      for (const item of result.Items ?? []) {
        const row = parseDispatchRow(item);
        if (row.candidateId !== id || row.state !== "needs_human") continue;
        const codes = z.array(z.string().regex(/^[a-z][a-z0-9-]{0,79}$/))
          .min(1).max(25).parse(item.handoffBlockerCodes);
        if (!uuid.safeParse(item.handoffArtifactId).success
          || !z.string().regex(/^[a-f0-9]{64}$/).safeParse(item.handoffSha256).success) {
          throw new Error("Handoff review metadata is incomplete");
        }
        found.push({ runId: row.runId, blockerCodes: codes, createdAt: row.createdAt });
        if (found.length >= max) break;
      }
      cursor = result.LastEvaluatedKey;
    } while (cursor && found.length < max);
    return found;
  }

  async ensurePending(candidateId: string, runId: string,
    envelope: ReturnType<typeof encodeCloudRunEnvelope>): Promise<DurableDispatchRecord> {
    const id = key(candidateId, runId);
    const parsed = decodeCloudRunEnvelope(envelope.body);
    if (parsed.kind !== "apply" || parsed.candidateId !== candidateId
      || parsed.runId !== runId || envelope.groupId !== candidateId
      || envelope.deduplicationId !== encodeCloudRunEnvelope(parsed).deduplicationId) {
      throw new Error("Invalid dispatch envelope");
    }
    const row = rowSchema.parse({ ...id, candidateId, runId,
      state: "pending_queue", body: envelope.body, groupId: envelope.groupId,
      deduplicationId: envelope.deduplicationId, createdAt: parsed.scheduledAt });
    const existing = await this.read(candidateId, runId);
    if (existing) return existing;
    try {
      await this.db.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: "DELETED" },
          ConditionExpression: "attribute_not_exists(pk)" } },
        { Put: { TableName: this.table, Item: { ...row,
          gsi1pk: "APPLICATION_DISPATCH", gsi1sk: `${row.createdAt}#${candidateId}#${runId}` },
          ConditionExpression: "attribute_not_exists(pk)" } },
      ] }));
      return row;
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name !== "TransactionCanceledException" && name !== "ConditionalCheckFailedException") throw error;
      const raced = await this.read(candidateId, runId);
      if (!raced) throw new Error("Dispatch unavailable or candidate deleted");
      return raced;
    }
  }

  async markQueued(candidateId: string, runId: string): Promise<void> {
    const row = await this.read(candidateId, runId);
    if (row?.state === "queued" || row?.state === "launched"
      || row?.state === "preview_complete" || row?.state === "completed") return;
    if (row?.state !== "pending_queue") throw new Error("Dispatch not pending");
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: key(candidateId, runId),
      UpdateExpression: "SET #state=:queued",
      ConditionExpression: "#state=:pending",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":queued": "queued", ":pending": "pending_queue" } }));
  }

  async markLaunched(candidateId: string, runId: string): Promise<void> {
    const row = await this.read(candidateId, runId);
    if (row?.state === "launched" || row?.state === "preview_complete"
      || row?.state === "completed") return;
    if (row?.state !== "queued") throw new Error("Dispatch not queued");
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: key(candidateId, runId),
      UpdateExpression: "SET #state=:launched REMOVE gsi1pk, gsi1sk",
      ConditionExpression: "#state=:queued",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":launched": "launched", ":queued": "queued" } }));
  }

  async markCompleted(candidateId: string, runId: string): Promise<void> {
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: key(candidateId, runId),
      UpdateExpression: "SET #state=:completed REMOVE gsi1pk, gsi1sk",
      ConditionExpression: "#state IN (:queued, :launched)",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":completed": "completed", ":queued": "queued",
        ":launched": "launched" } }));
  }

  /** A pre-submit preview is terminal for this task generation. It is not an
   * employer submission and must never become a confirmed receipt. */
  async markPreviewComplete(candidateId: string, runId: string, outcome: {
    status: "ready-for-review" | "needs-human"; blockerCount: number;
    resumeSha256: string; uploaded: boolean;
  }): Promise<void> {
    if (!Number.isSafeInteger(outcome.blockerCount) || outcome.blockerCount < 0
      || outcome.blockerCount > 100 || !/^[a-f0-9]{64}$/.test(outcome.resumeSha256)) {
      throw new Error("Invalid preview outcome");
    }
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: key(candidateId, runId),
      UpdateExpression: "SET #state=:preview, previewStatus=:status, previewBlockerCount=:count, previewResumeSha256=:sha, previewResumeUploaded=:uploaded REMOVE gsi1pk, gsi1sk",
      ConditionExpression: "#state=:launched",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":preview": "preview_complete", ":launched": "launched",
        ":status": outcome.status, ":count": outcome.blockerCount,
        ":sha": outcome.resumeSha256, ":uploaded": outcome.uploaded } }));
  }

  /** Link a ciphertext object only while this exact run owns a live lease and
   * no submit intent exists. Candidate deletion purges the entire object prefix. */
  async markHandoffPointer(candidateId: string, runId: string, leaseToken: string,
    job: OfficialJobIdentity, consentVersion: number, artifactId: string,
    sha256: string, nowEpoch: number): Promise<void> {
    const id = key(candidateId, runId);
    const token = uuid.parse(leaseToken);
    const artifact = uuid.parse(artifactId);
    if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(nowEpoch) || nowEpoch < 0
      || !Number.isSafeInteger(consentVersion) || consentVersion < 1) {
      throw new Error("Invalid handoff checkpoint");
    }
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: "LEASE" },
        ConditionExpression: "ownerToken=:token AND runId=:run AND expiresAt>:now",
        ExpressionAttributeValues: { ":token": token, ":run": runId, ":now": nowEpoch } } },
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: runConsentKey(runId) },
        ConditionExpression: "#state=:granted AND runId=:run AND #version=:version",
        ExpressionAttributeNames: { "#state": "state", "#version": "version" },
        ExpressionAttributeValues: { ":granted": "granted", ":run": runId,
          ":version": consentVersion } } },
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: officialJobKey(job) },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Update: { TableName: this.table, Key: id,
        UpdateExpression: "SET handoffArtifactId=:artifact, handoffSha256=:sha, handoffLeaseToken=:token",
        ConditionExpression: "#state=:launched AND (attribute_not_exists(handoffArtifactId) OR (handoffArtifactId=:artifact AND handoffSha256=:sha AND handoffLeaseToken=:token))",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":launched": "launched", ":artifact": artifact,
          ":sha": sha256, ":token": token } } },
    ] }));
  }

  /** Terminal pre-submit stop. The same transaction checks the exact saved
   * checkpoint, live owner lease, no submit intent, and no deletion marker. */
  async markNeedsHuman(candidateId: string, runId: string, leaseToken: string,
    job: OfficialJobIdentity, consentVersion: number, nowEpoch: number,
    blockerCodes: readonly string[]): Promise<void> {
    const id = key(candidateId, runId);
    const token = uuid.parse(leaseToken);
    if (!Array.isArray(blockerCodes) || blockerCodes.length < 1 || blockerCodes.length > 25
      || blockerCodes.some(code => !/^[a-z][a-z0-9-]{0,79}$/.test(code))
      || !Number.isSafeInteger(nowEpoch) || nowEpoch < 0
      || !Number.isSafeInteger(consentVersion) || consentVersion < 1) {
      throw new Error("Invalid handoff stop");
    }
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: "LEASE" },
        ConditionExpression: "ownerToken=:token AND runId=:run AND expiresAt>:now",
        ExpressionAttributeValues: { ":token": token, ":run": runId, ":now": nowEpoch } } },
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: runConsentKey(runId) },
        ConditionExpression: "#state=:granted AND runId=:run AND #version=:version",
        ExpressionAttributeNames: { "#state": "state", "#version": "version" },
        ExpressionAttributeValues: { ":granted": "granted", ":run": runId,
          ":version": consentVersion } } },
      { ConditionCheck: { TableName: this.table, Key: { pk: id.pk, sk: officialJobKey(job) },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Update: { TableName: this.table, Key: id,
        UpdateExpression: "SET #state=:human, handoffStatus=:status, handoffBlockerCodes=:codes, gsi1pk=:handoffPk, gsi1sk=:handoffSk",
        ConditionExpression: "#state=:launched AND handoffLeaseToken=:token AND attribute_exists(handoffArtifactId) AND attribute_exists(handoffSha256)",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":human": "needs_human", ":status": "needs-human",
          ":codes": [...new Set(blockerCodes)],
          ":handoffPk": `HANDOFF#${candidateId}`,
          ":handoffSk": `${String(nowEpoch).padStart(10, "0")}#${runId}`,
          ":launched": "launched", ":token": token } } },
    ] }));
  }

  async markBlocked(candidateId: string, runId: string): Promise<void> {
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: key(candidateId, runId),
      UpdateExpression: "SET #state=:blocked REMOVE gsi1pk, gsi1sk",
      ConditionExpression: "#state IN (:pending, :queued)",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":blocked": "blocked", ":pending": "pending_queue",
        ":queued": "queued" } }));
  }

  async markNeedsReconciliation(candidateId: string, runId: string): Promise<void> {
    await this.db.send(new UpdateCommand({ TableName: this.table, Key: key(candidateId, runId),
      UpdateExpression: "SET #state=:review REMOVE gsi1pk, gsi1sk",
      ConditionExpression: "#state IN (:pending, :queued, :launched)",
      ExpressionAttributeNames: { "#state": "state" },
      ExpressionAttributeValues: { ":review": "needs_reconciliation", ":pending": "pending_queue", ":queued": "queued",
        ":launched": "launched" } }));
  }

  async listPending(limit = 25): Promise<DurableDispatchRecord[]> {
    return (await this.queryPending(limit)).rows;
  }

  /** Rotate a bounded index window between sweeps. A single seeker's large
   * backlog cannot permanently hide another seeker's later queued run. */
  async listPendingWindow(limit = 100): Promise<DurableDispatchRecord[]> {
    const cursorKey = { pk: "APPLICATION_DISPATCH", sk: "SCAN_CURSOR" };
    const current = (await this.db.send(new GetCommand({ TableName: this.table,
      Key: cursorKey, ConsistentRead: true }))).Item;
    const version = current ? z.number().int().nonnegative().parse(current.version) : 0;
    const start = current?.cursor === null || current?.cursor === undefined ? undefined
      : z.record(z.string(), z.string()).parse(current.cursor);
    const result = await this.queryPending(limit, start);
    try {
      await this.db.send(new UpdateCommand({ TableName: this.table, Key: cursorKey,
        UpdateExpression: "SET #version=:next, #cursor=:cursor",
        ConditionExpression: current ? "#version=:previous" : "attribute_not_exists(pk)",
        ExpressionAttributeNames: { "#version": "version", "#cursor": "cursor" },
        ExpressionAttributeValues: { ":next": version + 1, ":cursor": result.cursor ?? null,
          ...(current ? { ":previous": version } : {}) } }));
    } catch (error) {
      // Another scheduler tick advanced the window first. Its cursor wins;
      // slot reservations still fence duplicate launches.
      if ((error as { name?: string }).name !== "ConditionalCheckFailedException") throw error;
    }
    return result.rows;
  }

  private async queryPending(limit: number,
    start?: QueryCommandInput["ExclusiveStartKey"]): Promise<{
      rows: DurableDispatchRecord[]; cursor?: QueryCommandInput["ExclusiveStartKey"];
    }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid dispatch limit");
    const rows: DurableDispatchRecord[] = [];
    let cursor: QueryCommandInput["ExclusiveStartKey"] = start;
    let invalid = 0;
    // Bounded pagination skips malformed/stale index rows without allowing
    // one damaged record to abort every scheduled dispatch tick.
    for (let page = 0; page < 4 && rows.length < limit; page++) {
      const result = await this.db.send(new QueryCommand({ TableName: this.table,
        IndexName: "gsi1", KeyConditionExpression: "gsi1pk=:pk",
        ExpressionAttributeValues: { ":pk": "APPLICATION_DISPATCH" },
        Limit: 25, ...(cursor ? { ExclusiveStartKey: cursor } : {}) }));
      for (const item of result.Items ?? []) {
        try {
          const row = parseDispatchRow(item);
          if (row.state === "pending_queue" || row.state === "queued") rows.push(row);
        } catch { invalid++; }
        if (rows.length >= limit) break;
      }
      cursor = result.LastEvaluatedKey;
      if (!cursor) break;
    }
    if (invalid) console.warn(`OpenApply dispatch skipped ${invalid} malformed index row(s)`);
    return { rows, cursor };
  }
}

/** One scheduler tick advances at most one browser launch. Querying Dynamo's
 * outbox never increments SQS receive counts. */
export async function dispatchOnePendingApplication(ports: {
  store: Pick<DynamoApplicationDispatchStore, "listPendingWindow" | "markQueued"
    | "markLaunched" | "markBlocked" | "markNeedsReconciliation">;
  isPaused?(candidateId: string, runId: string): Promise<boolean>;
  authorize(candidateId: string, runId: string): Promise<boolean>;
  hasAnotherActiveTask(candidateId: string, runId: string): Promise<boolean>;
  launch(candidateId: string, runId: string): Promise<"started" | "capacity_busy" | "already_stopped">;
}): Promise<"empty" | "started" | "capacity_busy" | "blocked" | "needs_reconciliation"> {
  // Four bounded index pages let an active seeker's backlog of more than one
  // page yield to another seeker without an unbounded scheduled sweep.
  const pending = await ports.store.listPendingWindow(100);
  let candidateBusy = false;
  for (const row of pending) {
    // The GSI is eventually consistent; a stale row is harmless to skip.
    if (row.state !== "pending_queue" && row.state !== "queued") continue;
    if (await ports.isPaused?.(row.candidateId, row.runId)) continue;
    if (!await ports.authorize(row.candidateId, row.runId)) {
      await ports.store.markBlocked(row.candidateId, row.runId);
      return "blocked";
    }
    // A job seeker's later run must not hide a different job seeker's run
    // behind it in the shared index while a browser slot remains free.
    if (await ports.hasAnotherActiveTask(row.candidateId, row.runId)) {
      candidateBusy = true;
      continue;
    }
    if (row.state === "pending_queue") {
      await ports.store.markQueued(row.candidateId, row.runId);
    }
    const outcome = await ports.launch(row.candidateId, row.runId);
    if (outcome === "started") {
      await ports.store.markLaunched(row.candidateId, row.runId);
      return "started";
    }
    if (outcome === "already_stopped") {
      await ports.store.markNeedsReconciliation(row.candidateId, row.runId);
      return "needs_reconciliation";
    }
    // A concurrent launch may acquire this candidate's active-task lock
    // between the read above and the conditional reservation.
    if (await ports.hasAnotherActiveTask(row.candidateId, row.runId)) {
      candidateBusy = true;
      continue;
    }
    return "capacity_busy";
  }
  return candidateBusy ? "capacity_busy" : "empty";
}

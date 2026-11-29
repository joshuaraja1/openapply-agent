import { DeleteCommand, GetCommand, QueryCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);

export interface CandidateSiteSessionCleanup {
  /** Stop every bound sign-in task and confirm ECS STOPPED. */
  stopCandidateSignInTasks(candidateId: string): Promise<"stopped" | "pending">;
  /** Remove account site rows only after candidate vault version purge. */
  purgeMetadata(candidateId: string): Promise<boolean>;
}

export interface ExactSiteSignInTaskStop {
  stopAndWait(candidateId: string, ownerTaskArn: string): Promise<void>;
}

/** A separate table from the run ledger. The caller first writes DELETED,
 * fences further site intent/registry writes, and waits out in-flight uploads.
 * Query is strongly consistent; a partial deletion is retried next tick. */
export class DynamoCandidateSiteSessionCleanup implements CandidateSiteSessionCleanup {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly siteTable: string, private readonly deletionTable: string,
    private readonly tasks: ExactSiteSignInTaskStop) {
    if (siteTable !== "openapply-staging-site-sessions"
      || !deletionTable.trim() || deletionTable === siteTable) {
      throw new Error("Invalid site cleanup tables");
    }
  }

  private async requireDeletion(candidateId: string): Promise<void> {
    const pk = `CANDIDATE#${uuid.parse(candidateId)}`;
    const row = (await this.db.send(new GetCommand({ TableName: this.deletionTable,
      Key: { pk, sk: "DELETED" }, ConsistentRead: true }))).Item;
    if (row?.pk !== pk || row.sk !== "DELETED" || row.candidateId !== candidateId
      || row.state !== "pending") throw new Error("Candidate deletion marker unavailable");
  }

  private async rows(candidateId: string, limitPages = 100): Promise<Array<Record<string, unknown>>> {
    const pk = `CANDIDATE#${uuid.parse(candidateId)}`;
    const rows: Array<Record<string, unknown>> = [];
    let cursor: Record<string, unknown> | undefined;
    for (let page = 0; page < limitPages; page++) {
      const result = await this.db.send(new QueryCommand({ TableName: this.siteTable,
        KeyConditionExpression: "pk=:pk", ExpressionAttributeValues: { ":pk": pk },
        ConsistentRead: true, Limit: 100,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}) }));
      for (const row of result.Items ?? []) {
        if (row.pk !== pk || typeof row.sk !== "string"
          || (!row.sk.startsWith("CONNECT#") && !row.sk.startsWith("SITE#"))) {
          throw new Error("Invalid candidate site row");
        }
        rows.push(row);
      }
      if (!result.LastEvaluatedKey) return rows;
      cursor = result.LastEvaluatedKey;
    }
    throw new Error("Candidate site row scan exceeded bound");
  }

  async stopCandidateSignInTasks(candidateId: string): Promise<"stopped" | "pending"> {
    await this.requireDeletion(candidateId);
    const rows = await this.rows(candidateId);
    for (const row of rows) {
      if (!String(row.sk).startsWith("CONNECT#")) continue;
      if (row.state === "saved" || row.state === "aborted") continue;
      if (row.state !== "pending" && row.state !== "consented"
        && row.state !== "saving" && row.state !== "aborting") {
        throw new Error("Invalid site handoff state");
      }
      if (row.ownerTaskArn === undefined) {
        if (row.state !== "pending") throw new Error("Bound site handoff task is missing");
        continue;
      }
      await this.tasks.stopAndWait(candidateId, taskArn.parse(row.ownerTaskArn));
    }
    return "stopped";
  }

  async purgeMetadata(candidateId: string): Promise<boolean> {
    const pk = `CANDIDATE#${uuid.parse(candidateId)}`;
    for (let batch = 0; batch < 20; batch++) {
      await this.requireDeletion(candidateId);
      const result = await this.db.send(new QueryCommand({ TableName: this.siteTable,
        KeyConditionExpression: "pk=:pk", ExpressionAttributeValues: { ":pk": pk },
        ConsistentRead: true, Limit: 100 }));
      const rows = result.Items ?? [];
      if (rows.length === 0 && !result.LastEvaluatedKey) return true;
      if (rows.length === 0) throw new Error("Candidate site purge made no progress");
      for (const row of rows) {
        if (row.pk !== pk || typeof row.sk !== "string"
          || (!row.sk.startsWith("CONNECT#") && !row.sk.startsWith("SITE#"))) {
          throw new Error("Invalid candidate site row");
        }
        await this.db.send(new DeleteCommand({ TableName: this.siteTable,
          Key: { pk, sk: row.sk }, ConditionExpression: "attribute_exists(pk)" }));
      }
    }
    return false;
  }
}

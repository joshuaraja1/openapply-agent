import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey, type OfficialJobIdentity } from "./durable-journal.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskDefinitionArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const reviewerArn = z.string().regex(
  /^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const permit = z.strictObject({
  pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid,
  state: z.literal("approved"), jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  consentVersion: z.number().int().positive(),
  taskDefinitionArn, approvedBy: reviewerArn,
  approvedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(),
});

/** An operator must create a permit for one consented run and one immutable
 * reviewed task revision. No candidate-facing API creates these rows. */
export class DynamoRealSubmissionPermit {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, private readonly operatorIds: readonly string[]) {
    if (table !== "openapply-staging-run-ledger") throw new Error("Invalid permit ledger");
    if (operatorIds.length < 1 || operatorIds.length > 20
      || operatorIds.some(id => !reviewerArn.safeParse(id).success)) {
      throw new Error("Reviewed operator allowlist unavailable");
    }
  }

  /** Create once after an operator reviewed the exact posting and consent.
   * Transactional fences prevent issuance for a revoked, deleted, already
   * launched, or already submitted run even if preflight reads become stale. */
  async issue(input: { candidateId: string; runId: string; job: OfficialJobIdentity;
    consentVersion: number; reviewedTaskArn: string; approvedBy: string;
    nowEpoch: number; lifetimeSeconds: number }): Promise<void> {
    const candidate = uuid.parse(input.candidateId);
    const run = uuid.parse(input.runId);
    const reviewed = taskDefinitionArn.parse(input.reviewedTaskArn);
    const reviewer = reviewerArn.parse(input.approvedBy);
    if (!this.operatorIds.includes(reviewer)
      || input.job.provider.toLowerCase() !== "greenhouse"
      || !Number.isSafeInteger(input.consentVersion) || input.consentVersion < 1
      || !Number.isSafeInteger(input.nowEpoch) || input.nowEpoch < 0
      || !Number.isSafeInteger(input.lifetimeSeconds)
      || input.lifetimeSeconds < 60 || input.lifetimeSeconds > 900) {
      throw new Error("Real submission permit request unavailable");
    }
    const pk = `CANDIDATE#${candidate}`;
    const jobKey = officialJobKey(input.job);
    const sk = `REAL_SUBMISSION_PERMIT#${run}`;
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `RUN#${run}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND consentVersion=:version AND jobKey=:job",
        ExpressionAttributeValues: { ":candidate": candidate, ":run": run,
          ":version": input.consentVersion, ":job": jobKey } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `CONSENT#${run}` },
        ConditionExpression: "runId=:run AND version=:version AND #state=:granted",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":run": run, ":version": input.consentVersion,
          ":granted": "granted" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `DISPATCH#${run}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:queued",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": candidate, ":run": run,
          ":queued": "queued" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: jobKey },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { Put: { TableName: this.table,
        Item: { pk, sk, candidateId: candidate, runId: run, state: "approved",
          jobKey, consentVersion: input.consentVersion, taskDefinitionArn: reviewed,
          approvedBy: reviewer, approvedAtEpoch: input.nowEpoch,
          expiresAtEpoch: input.nowEpoch + input.lifetimeSeconds },
        ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
  }

  async allows(candidateId: string, runId: string, job: OfficialJobIdentity,
    consentVersion: number, reviewedTaskArn: string,
    nowEpoch = Math.floor(Date.now() / 1000)): Promise<boolean> {
    const candidate = uuid.parse(candidateId);
    const run = uuid.parse(runId);
    taskDefinitionArn.parse(reviewedTaskArn);
    if (job.provider.toLowerCase() !== "greenhouse"
      || !Number.isSafeInteger(consentVersion) || consentVersion < 1
      || !Number.isSafeInteger(nowEpoch) || nowEpoch < 0) return false;
    const pk = `CANDIDATE#${candidate}`;
    const sk = `REAL_SUBMISSION_PERMIT#${run}`;
    const [result, deleted] = await Promise.all([
      this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk, sk }, ConsistentRead: true })),
      this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk, sk: "DELETED" }, ConsistentRead: true })),
    ]);
    if (deleted.Item || !result.Item) return false;
    const parsed = permit.safeParse(result.Item);
    if (!parsed.success) return false;
    const row = parsed.data;
    return row.pk === pk && row.sk === sk
      && row.candidateId === candidate && row.runId === run
      && row.jobKey === officialJobKey(job)
      && row.consentVersion === consentVersion
      && row.taskDefinitionArn === reviewedTaskArn
      && this.operatorIds.includes(row.approvedBy)
      && row.approvedAtEpoch <= nowEpoch
      && row.expiresAtEpoch > nowEpoch
      && row.expiresAtEpoch - row.approvedAtEpoch <= 24 * 60 * 60;
  }
}

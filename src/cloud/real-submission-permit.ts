import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey, type OfficialJobIdentity } from "./durable-journal.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskDefinitionArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const permit = z.strictObject({
  pk: z.string(), sk: z.string(), candidateId: uuid, runId: uuid,
  state: z.literal("approved"), jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  consentVersion: z.number().int().positive(),
  taskDefinitionArn, approvedBy: z.string().trim().min(1).max(160),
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
      || operatorIds.some(id => !/^[A-Za-z0-9@._-]{3,160}$/.test(id))) {
      throw new Error("Reviewed operator allowlist unavailable");
    }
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

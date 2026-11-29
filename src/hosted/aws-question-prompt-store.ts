import { createHash, createPublicKey, verify } from "node:crypto";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey } from "../cloud/durable-journal.js";
import { exactClassicGreenhousePost } from "../cloud/reviewed-form-action.js";
import { isExactGreenhouseEmbed } from "../browser/greenhouse-frame.js";
import { greenhouseFormFingerprint } from "../browser/greenhouse-question-snapshot.js";
import type { QuestionApprovalPorts, TrustedQuestionPrompt } from "./question-approval.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reviewer = z.string().regex(/^arn:aws[a-z-]*:(?:iam|sts)::\d{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_\/-]{1,180}$/);
const question = z.strictObject({
  name: z.string().min(1).max(160), id: z.string().min(1).max(160).nullable(),
  kind: z.enum(["text", "textarea", "select", "radio", "checkbox", "file"]),
  inputType: z.string().max(40).nullable(), multiple: z.boolean(),
  accept: z.string().max(160).nullable(), group: z.string().max(300).nullable(),
  label: z.string().min(1).max(300), question: z.string().min(1).max(500),
  required: z.boolean(), choices: z.array(z.strictObject({
    id: z.string().max(160).nullable(), label: z.string().min(1).max(300),
    value: z.string().max(160),
  })).max(100),
});
const snapshotSchema = z.strictObject({
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  embedUrl: z.url().max(4096), postUrl: z.url().max(4096),
  formFingerprint: digest, hiddenNames: z.array(z.string().min(1).max(160)).max(120),
  questions: z.array(question.extend({ fingerprint: digest })).min(1).max(80),
});
const payloadSchema = z.strictObject({
  candidateId: uuid, runId: uuid, subjectId: z.string().min(1).max(200),
  promptId: uuid, leaseToken: uuid, consentVersion: z.number().int().positive(),
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  embedUrl: z.url().max(4096), postUrl: z.url().max(4096),
  formFingerprint: digest, snapshotSha256: digest, snapshot: snapshotSchema,
  question, questionFingerprint: digest,
  capturedAtEpoch: z.number().int().positive(),
  expiresAtEpoch: z.number().int().positive(), attestedBy: reviewer,
});
const signedSchema = z.strictObject({ payload: payloadSchema,
  signatureBase64: z.base64().max(256) });

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Shared v1 signing bytes for an independent owner. Parse first, then sort
 * all object keys recursively; arrays retain their original order. */
export function canonicalQuestionPromptPayload(value: unknown): Buffer {
  return Buffer.from(canonical(payloadSchema.parse(value)), "utf8");
}

/** Stable digest for the complete signed #334 snapshot, excluding browser-only
 * hidden values. The attester must use this exact helper before signing. */
export function questionSnapshotDigest(value: unknown): string {
  return createHash("sha256").update(canonical(snapshotSchema.parse(value))).digest("hex");
}
const runSchema = z.object({ candidateId: uuid, runId: uuid,
  subjectId: z.string(), jobKey: z.string(), consentVersion: z.number().int().positive(),
  job: z.object({ provider: z.literal("greenhouse"),
    employerId: z.string().min(1), requisitionId: z.string().regex(/^\d{1,20}$/) }) });
const rowSchema = z.object({ pk: z.string(), sk: z.string(),
  candidateId: uuid, runId: uuid, subjectId: z.string(), promptId: uuid,
  job: runSchema.shape.job, jobKey: z.string(), formFingerprint: digest,
  questionFingerprint: digest, questionText: z.string().min(1),
  capturedAtEpoch: z.number().int(), expiresAtEpoch: z.number().int(),
  consentVersion: z.number().int().positive(), state: z.literal("needs_human"),
  attestedBy: reviewer, snapshotSha256: digest, leaseToken: uuid,
  reviewedFormActionEpoch: z.number().int() });

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function key(candidateId: string, runId: string, promptId: string) {
  return { pk: `CANDIDATE#${uuid.parse(candidateId)}`,
    sk: `QUESTION_PROMPT#${uuid.parse(runId)}#${uuid.parse(promptId)}` };
}

/** No route or task role uses this store. The trusted owner must independently
 * inspect the live employer frame and sign the capture with a private key that
 * is unavailable to browser tasks. A signature over a browser claim alone is
 * insufficient; the attester is responsible for re-snapshotting the frame. */
export class DynamoQuestionPromptStore implements Pick<QuestionApprovalPorts, "loadTrustedPrompt"> {
  private readonly keys = new Map<string, ReturnType<typeof createPublicKey>>();
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly table: string, reviewerPublicKeys: ReadonlyMap<string, string>,
    private readonly nowEpoch: () => number = () => Math.floor(Date.now() / 1000)) {
    if (!table || reviewerPublicKeys.size < 1) throw new Error("Prompt writer unavailable");
    for (const [id, pem] of reviewerPublicKeys) {
      reviewer.parse(id);
      const publicKey = createPublicKey(pem);
      if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Ed25519 reviewer key required");
      this.keys.set(id, publicKey);
    }
  }

  async createSignedPrompt(value: unknown): Promise<void> {
    const { payload, signatureBase64 } = signedSchema.parse(value);
    const publicKey = this.keys.get(payload.attestedBy);
    if (!publicKey || !verify(null, canonicalQuestionPromptPayload(payload), publicKey,
      Buffer.from(signatureBase64, "base64"))) throw new Error("Independent question attestation unavailable");
    const now = this.nowEpoch();
    const capturedQuestion = payload.snapshot.questions.find(item =>
      item.fingerprint === payload.questionFingerprint);
    const rawQuestions = payload.snapshot.questions.map(({ fingerprint: _fingerprint, ...raw }) => raw);
    const expectedFormFingerprint = greenhouseFormFingerprint(payload.snapshot);
    if (payload.snapshotSha256 !== questionSnapshotDigest(payload.snapshot)
      || payload.formFingerprint !== expectedFormFingerprint
      || JSON.stringify(payload.snapshot.hiddenNames)
        !== JSON.stringify([...payload.snapshot.hiddenNames].sort())
      || new Set(payload.snapshot.questions.map(item => item.name)).size
        !== payload.snapshot.questions.length
      || payload.snapshot.jobKey !== payload.jobKey
      || payload.snapshot.embedUrl !== payload.embedUrl
      || payload.snapshot.postUrl !== payload.postUrl
      || payload.snapshot.formFingerprint !== payload.formFingerprint
      || !capturedQuestion
      || canonical({ ...payload.question, fingerprint: payload.questionFingerprint })
        !== canonical(capturedQuestion)
      || new Set(payload.snapshot.questions.map(item => item.fingerprint)).size
        !== payload.snapshot.questions.length
      || payload.snapshot.questions.some((item, index) => item.fingerprint !== sha256({ version: 1,
        formFingerprint: payload.formFingerprint, question: rawQuestions[index] }))) {
      throw new Error("Attested question snapshot changed");
    }
    if (!Number.isSafeInteger(now) || now < payload.capturedAtEpoch
      || now >= payload.expiresAtEpoch
      || payload.expiresAtEpoch - payload.capturedAtEpoch > 3600
      || payload.questionFingerprint !== sha256({ version: 1,
        formFingerprint: payload.formFingerprint, question: payload.question })) {
      throw new Error("Question capture expired or changed");
    }
    const pk = `CANDIDATE#${payload.candidateId}`;
    const read = async (sk: string) => (await this.db.send(new GetCommand({
      TableName: this.table, Key: { pk, sk }, ConsistentRead: true }))).Item;
    if (await read("DELETED")) throw new Error("Job seeker deletion pending");
    const run = runSchema.parse(await read(`RUN#${payload.runId}`));
    if (run.candidateId !== payload.candidateId || run.runId !== payload.runId
      || run.subjectId !== payload.subjectId || run.consentVersion !== payload.consentVersion
      || run.jobKey !== payload.jobKey || officialJobKey(run.job) !== payload.jobKey
      || !isExactGreenhouseEmbed(payload.embedUrl, {
        boardToken: run.job.employerId, requisitionId: run.job.requisitionId })
      || !exactClassicGreenhousePost(payload.postUrl, run.job.employerId,
        run.job.requisitionId)) throw new Error("Exact employer question unavailable");
    const action = await read(`REVIEWED_FORM_ACTION#${payload.runId}`);
    if (action?.state !== "reviewed" || action.candidateId !== payload.candidateId
      || action.runId !== payload.runId || action.jobKey !== payload.jobKey
      || action.ownerToken !== payload.leaseToken
      || action.postUrl !== payload.postUrl
      || action.consentVersion !== payload.consentVersion
      || !Number.isSafeInteger(action.reviewedAtEpoch)
      || !Number.isSafeInteger(action.expiresAtEpoch)
      || action.expiresAtEpoch <= now || action.reviewedAtEpoch > now) {
      throw new Error("Reviewed employer form action unavailable");
    }
    const promptKey = key(payload.candidateId, payload.runId, payload.promptId);
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `RUN#${payload.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND subjectId=:subject AND jobKey=:job AND consentVersion=:version AND job=:jobObject",
        ExpressionAttributeValues: { ":candidate": payload.candidateId,
          ":run": payload.runId, ":subject": payload.subjectId, ":job": payload.jobKey,
          ":version": payload.consentVersion, ":jobObject": run.job } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `CONSENT#${payload.runId}` },
        ConditionExpression: "runId=:run AND #version=:version AND #state=:granted AND #scope=:scope",
        ExpressionAttributeNames: { "#version": "version", "#state": "state", "#scope": "scope" },
        ExpressionAttributeValues: { ":run": payload.runId, ":version": payload.consentVersion,
          ":granted": "granted", ":scope": "apply-one-job" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "LEASE" },
        ConditionExpression: "ownerToken=:owner AND runId=:run AND expiresAt>:now",
        ExpressionAttributeValues: { ":owner": payload.leaseToken, ":run": payload.runId,
          ":now": now } } },
      { ConditionCheck: { TableName: this.table,
        Key: { pk, sk: `REVIEWED_FORM_ACTION#${payload.runId}` },
        ConditionExpression: "#state=:reviewed AND candidateId=:candidate AND runId=:run AND jobKey=:job AND ownerToken=:owner AND postUrl=:post AND consentVersion=:version AND reviewedAtEpoch=:reviewedAt AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":reviewed": "reviewed", ":candidate": payload.candidateId,
          ":run": payload.runId, ":job": payload.jobKey, ":owner": payload.leaseToken,
          ":post": payload.postUrl, ":version": payload.consentVersion,
          ":reviewedAt": action.reviewedAtEpoch, ":now": now } } },
      { Put: { TableName: this.table, Item: { ...promptKey,
        candidateId: payload.candidateId, runId: payload.runId,
        subjectId: payload.subjectId, promptId: payload.promptId,
        job: run.job, jobKey: payload.jobKey, formFingerprint: payload.formFingerprint,
        questionFingerprint: payload.questionFingerprint,
        questionText: payload.question.question, capturedAtEpoch: payload.capturedAtEpoch,
        expiresAtEpoch: payload.expiresAtEpoch, consentVersion: payload.consentVersion,
        state: "needs_human", attestedBy: payload.attestedBy,
        snapshotSha256: payload.snapshotSha256, leaseToken: payload.leaseToken,
        reviewedFormActionEpoch: action.reviewedAtEpoch },
        ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
  }

  async loadTrustedPrompt(candidateId: string, runId: string,
    promptId: string): Promise<TrustedQuestionPrompt | undefined> {
    const itemKey = key(candidateId, runId, promptId);
    const row = await this.db.send(new GetCommand({ TableName: this.table,
      Key: itemKey, ConsistentRead: true }));
    const parsed = rowSchema.safeParse(row.Item);
    if (!parsed.success) return undefined;
    const value = parsed.data;
    const now = this.nowEpoch();
    if (value.pk !== itemKey.pk || value.sk !== itemKey.sk
      || value.candidateId !== candidateId || value.runId !== runId
      || value.promptId !== promptId || value.jobKey !== officialJobKey(value.job)
      || !this.keys.has(value.attestedBy) || !Number.isSafeInteger(now)
      || now < value.capturedAtEpoch || now >= value.expiresAtEpoch
      || value.expiresAtEpoch - value.capturedAtEpoch > 3600) return undefined;
    // The approval handler rechecks consent, and its create transaction fences
    // every relevant row. Avoid even displaying a stale prompt after deletion,
    // run replacement, consent withdrawal, or form-action revocation.
    const pk = itemKey.pk;
    const read = async (sk: string) => (await this.db.send(new GetCommand({
      TableName: this.table, Key: { pk, sk }, ConsistentRead: true }))).Item;
    const [deleted, runRaw, consent, action, dispatch] = await Promise.all([
      read("DELETED"), read(`RUN#${runId}`), read(`CONSENT#${runId}`),
      read(`REVIEWED_FORM_ACTION#${runId}`), read(`DISPATCH#${runId}`),
    ]);
    const run = runSchema.safeParse(runRaw);
    if (deleted || !run.success || run.data.candidateId !== candidateId
      || run.data.runId !== runId || run.data.subjectId !== value.subjectId
      || run.data.jobKey !== value.jobKey || run.data.consentVersion !== value.consentVersion
      || officialJobKey(run.data.job) !== value.jobKey
      || consent?.runId !== runId || consent.version !== value.consentVersion
      || consent.state !== "granted" || consent.scope !== "apply-one-job"
      || action?.state !== "reviewed" || action.candidateId !== candidateId
      || action.runId !== runId || action.jobKey !== value.jobKey
      || action.ownerToken !== value.leaseToken
      || action.consentVersion !== value.consentVersion
      || action.reviewedAtEpoch !== value.reviewedFormActionEpoch
      || action.expiresAtEpoch <= now
      || dispatch?.candidateId !== candidateId || dispatch.runId !== runId
      || dispatch.state !== "needs_human"
      || dispatch.handoffStatus !== "needs-human"
      || dispatch.handoffLeaseToken !== value.leaseToken
      || !uuid.safeParse(dispatch.handoffArtifactId).success
      || !digest.safeParse(dispatch.handoffSha256).success
      || dispatch.reviewedRetryRunId !== undefined) return undefined;
    return { candidateId, runId, subjectId: value.subjectId, promptId,
      job: value.job, formFingerprint: value.formFingerprint,
      questionFingerprint: value.questionFingerprint, questionText: value.questionText,
      capturedAtEpoch: value.capturedAtEpoch, expiresAtEpoch: value.expiresAtEpoch,
      consentVersion: value.consentVersion, leaseToken: value.leaseToken,
      state: "needs_human" };
  }
}

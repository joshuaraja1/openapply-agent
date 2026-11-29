import { createHash, createPublicKey, verify } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { officialJobKey } from "../cloud/durable-journal.js";
import { exactClassicGreenhousePost } from "../cloud/reviewed-form-action.js";
import { isExactGreenhouseEmbed } from "../browser/greenhouse-frame.js";
import { greenhouseFormFingerprint } from "../browser/greenhouse-question-snapshot.js";
import { officialLeadReviewFingerprint } from "../cloud/real-submission-permit.js";
import { requireHostedAccess } from "./entitlement.js";
import { entitlementStateKey } from "./entitlement-state.js";
import type { DynamoCandidatePlanStatus } from "./aws-plan-status.js";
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
  leadId: uuid, reviewedLeadFingerprint: digest,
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
  subjectId: z.string(), leadId: uuid, jobKey: z.string(), consentVersion: z.number().int().positive(),
  job: z.object({ provider: z.literal("greenhouse"),
    employerId: z.string().min(1), requisitionId: z.string().regex(/^\d{1,20}$/) }) });
const rowSchema = z.object({ pk: z.string(), sk: z.string(),
  candidateId: uuid, runId: uuid, subjectId: z.string(), promptId: uuid,
  job: runSchema.shape.job, jobKey: z.string(), formFingerprint: digest,
  questionFingerprint: digest, questionText: z.string().min(1),
  capturedAtEpoch: z.number().int(), expiresAtEpoch: z.number().int(),
  consentVersion: z.number().int().positive(), state: z.literal("needs_human"),
  attestedBy: reviewer, snapshotSha256: digest, leaseToken: uuid,
  leadId: uuid, reviewedLeadFingerprint: digest,
  signedPayload: payloadSchema, signatureBase64: z.base64().max(256) });
const MAX_PROMPT_SECONDS = 7 * 24 * 60 * 60;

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
    private readonly paidRows: Pick<DynamoCandidatePlanStatus, "loadStablePaidRows">,
    private readonly entitlementTable: string,
    private readonly nowEpoch: () => number = () => Math.floor(Date.now() / 1000)) {
    if (!table || !entitlementTable || reviewerPublicKeys.size < 1) throw new Error("Prompt writer unavailable");
    for (const [id, pem] of reviewerPublicKeys) {
      reviewer.parse(id);
      const publicKey = createPublicKey(pem);
      if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Ed25519 reviewer key required");
      this.keys.set(id, publicKey);
    }
  }

  /** Return only opaque IDs under this exact job seeker's run. The detail read
   * verifies the signed row and current handoff before exposing question text.
   * Never silently truncate a form with more prompts than the supported cap. */
  async listPromptIds(candidateId: string, runId: string): Promise<string[]> {
    const id = uuid.parse(candidateId);
    const run = uuid.parse(runId);
    const prefix = `QUESTION_PROMPT#${run}#`;
    const ids: string[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await this.db.send(new QueryCommand({ TableName: this.table,
        KeyConditionExpression: "pk=:pk AND begins_with(sk,:prefix)",
        ExpressionAttributeValues: { ":pk": `CANDIDATE#${id}`, ":prefix": prefix },
        ProjectionExpression: "pk,sk,candidateId,runId,promptId",
        ConsistentRead: true, Limit: 20,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}) }));
      for (const row of page.Items ?? []) {
        if (row.pk !== `CANDIDATE#${id}` || row.candidateId !== id
          || row.runId !== run || typeof row.promptId !== "string"
          || row.sk !== `${prefix}${row.promptId}` || !uuid.safeParse(row.promptId).success) {
          throw new Error("Question prompt index is unavailable");
        }
        ids.push(row.promptId);
        if (ids.length > 80) throw new Error("Too many question prompts");
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return ids;
  }

  async createSignedPrompt(value: unknown): Promise<void> {
    const { payload, signatureBase64 } = signedSchema.parse(value);
    const signingBytes = canonicalQuestionPromptPayload(payload);
    if (signingBytes.byteLength > 100_000) throw new Error("Question capture is too large");
    const publicKey = this.keys.get(payload.attestedBy);
    if (!publicKey || !verify(null, signingBytes, publicKey,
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
      || payload.expiresAtEpoch - payload.capturedAtEpoch > MAX_PROMPT_SECONDS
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
      || run.leadId !== payload.leadId
      || run.jobKey !== payload.jobKey || officialJobKey(run.job) !== payload.jobKey
      || !isExactGreenhouseEmbed(payload.embedUrl, {
        boardToken: run.job.employerId, requisitionId: run.job.requisitionId })
      || !exactClassicGreenhousePost(payload.postUrl, run.job.employerId,
        run.job.requisitionId)) throw new Error("Exact employer question unavailable");
    // Capture occurs before submit intent and before the terminal human handoff.
    // The official lead and operator permit are checked only at capture time;
    // a later answer cannot authorize a send without a fresh reviewed action.
    const [dispatch, task, permit, lead, intent] = await Promise.all([
      read(`DISPATCH#${payload.runId}`), read(`TASK#${payload.runId}`),
      read(`REAL_SUBMISSION_PERMIT#${payload.runId}`),
      (await this.db.send(new GetCommand({ TableName: this.table,
        Key: { pk: `LEAD#${run.leadId}`, sk: "VERIFIED" }, ConsistentRead: true }))).Item,
      read(payload.jobKey),
    ]);
    let leadFingerprint: string;
    try { leadFingerprint = officialLeadReviewFingerprint(lead); }
    catch { throw new Error("Verified employer lead unavailable"); }
    if (intent || leadFingerprint !== payload.reviewedLeadFingerprint
      || dispatch?.candidateId !== payload.candidateId
      || dispatch.runId !== payload.runId || dispatch.state !== "launched"
      || task?.candidateId !== payload.candidateId || task.runId !== payload.runId
      || task.state !== "started" || task.realSubmission !== true
      || permit?.candidateId !== payload.candidateId || permit.runId !== payload.runId
      || permit.state !== "approved" || permit.jobKey !== payload.jobKey
      || permit.leadId !== run.leadId || permit.consentVersion !== payload.consentVersion
      || permit.taskDefinitionArn !== task.taskDefinitionArn
      || permit.reviewedLeadFingerprint !== leadFingerprint
      || permit.reviewedPostingUrl !== lead?.canonicalUrl
      || !Number.isSafeInteger(permit.expiresAtEpoch) || permit.expiresAtEpoch <= now
      || lead?.status !== "open" || lead.jobKey !== payload.jobKey
      || lead.leadId !== run.leadId || lead.embeddedApplicationUrl !== undefined
      || !Number.isSafeInteger(lead.expiresAt) || lead.expiresAt <= now) {
      throw new Error("Pre-submit question capture unavailable");
    }
    const stable = await this.paidRows.loadStablePaidRows(payload.subjectId);
    if (!stable) throw new Error("Current paid access unavailable");
    const access = requireHostedAccess(payload.subjectId,
      stable.rows.filter(row => row.record.kind !== "free-grant")
          .map(row => row.record), new Date(now * 1000));
    if (access.kind === "free-grant") throw new Error("Current paid access unavailable");
    const exact = stable.rows.find(row => row.sk === `ENTITLEMENT#${access.kind}#${access.sourceId}`);
    if (!exact || exact.pk !== `SUBJECT#${payload.subjectId}`) {
      throw new Error("Current paid access unavailable");
    }
    const promptKey = key(payload.candidateId, payload.runId, payload.promptId);
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `RUN#${payload.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND subjectId=:subject AND leadId=:lead AND jobKey=:job AND consentVersion=:version AND job=:jobObject",
        ExpressionAttributeValues: { ":candidate": payload.candidateId,
          ":run": payload.runId, ":subject": payload.subjectId, ":lead": run.leadId,
          ":job": payload.jobKey, ":version": payload.consentVersion,
          ":jobObject": run.job } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `CONSENT#${payload.runId}` },
        ConditionExpression: "runId=:run AND #version=:version AND #state=:granted AND #scope=:scope",
        ExpressionAttributeNames: { "#version": "version", "#state": "state", "#scope": "scope" },
        ExpressionAttributeValues: { ":run": payload.runId, ":version": payload.consentVersion,
          ":granted": "granted", ":scope": "apply-one-job" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: "LEASE" },
        ConditionExpression: "ownerToken=:owner AND runId=:run AND expiresAt>:now",
        ExpressionAttributeValues: { ":owner": payload.leaseToken, ":run": payload.runId,
          ":now": now } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `DISPATCH#${payload.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:launched",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": payload.candidateId,
          ":run": payload.runId, ":launched": "launched" } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: `TASK#${payload.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:started AND realSubmission=:real AND taskDefinitionArn=:task",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": payload.candidateId,
          ":run": payload.runId, ":started": "started", ":real": true,
          ":task": task.taskDefinitionArn } } },
      { ConditionCheck: { TableName: this.table,
        Key: { pk, sk: `REAL_SUBMISSION_PERMIT#${payload.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:approved AND jobKey=:job AND leadId=:lead AND consentVersion=:version AND taskDefinitionArn=:task AND reviewedLeadFingerprint=:fingerprint AND reviewedPostingUrl=:url AND expiresAtEpoch>:now",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":candidate": payload.candidateId, ":run": payload.runId,
          ":approved": "approved", ":job": payload.jobKey, ":lead": run.leadId,
          ":version": payload.consentVersion, ":task": task.taskDefinitionArn,
          ":fingerprint": leadFingerprint, ":url": lead.canonicalUrl,
          ":now": now } } },
      { ConditionCheck: { TableName: this.table,
        Key: { pk: `LEAD#${run.leadId}`, sk: "VERIFIED" },
        ConditionExpression: "#status=:open AND leadId=:lead AND jobKey=:job AND canonicalUrl=:url AND sourceKey=:source AND provenance=:provenance AND verifiedAtEpoch=:verified AND attribute_not_exists(embeddedApplicationUrl) AND expiresAt>:now",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":open": "open", ":lead": run.leadId,
          ":job": payload.jobKey, ":url": lead.canonicalUrl, ":source": lead.sourceKey,
          ":provenance": lead.provenance, ":verified": lead.verifiedAtEpoch,
          ":now": now } } },
      { ConditionCheck: { TableName: this.table, Key: { pk, sk: payload.jobKey },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.entitlementTable,
        Key: { pk: exact.pk, sk: exact.sk },
        ConditionExpression: "attribute_exists(pk) AND #record=:record",
        ExpressionAttributeNames: { "#record": "record" },
        ExpressionAttributeValues: { ":record": exact.record } } },
      { ConditionCheck: { TableName: this.entitlementTable,
        Key: { pk: exact.pk, sk: entitlementStateKey },
        ConditionExpression: "revision=:revision",
        ExpressionAttributeValues: { ":revision": stable.revision } } },
      { Put: { TableName: this.table, Item: { ...promptKey,
        candidateId: payload.candidateId, runId: payload.runId,
        subjectId: payload.subjectId, promptId: payload.promptId,
        job: run.job, jobKey: payload.jobKey, leadId: run.leadId,
        reviewedLeadFingerprint: leadFingerprint,
        formFingerprint: payload.formFingerprint,
        questionFingerprint: payload.questionFingerprint,
        questionText: payload.question.question, capturedAtEpoch: payload.capturedAtEpoch,
        expiresAtEpoch: payload.expiresAtEpoch, consentVersion: payload.consentVersion,
        state: "needs_human", attestedBy: payload.attestedBy,
        snapshotSha256: payload.snapshotSha256, leaseToken: payload.leaseToken,
        signedPayload: payload, signatureBase64 },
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
    const signed = value.signedPayload;
    const signedBytes = canonicalQuestionPromptPayload(signed);
    const publicKey = this.keys.get(signed.attestedBy);
    if (value.pk !== itemKey.pk || value.sk !== itemKey.sk
      || value.candidateId !== candidateId || value.runId !== runId
      || value.promptId !== promptId || value.jobKey !== officialJobKey(value.job)
      || value.attestedBy !== signed.attestedBy || !publicKey
      || value.candidateId !== signed.candidateId || value.runId !== signed.runId
      || value.subjectId !== signed.subjectId || value.promptId !== signed.promptId
      || value.leadId !== signed.leadId
      || value.reviewedLeadFingerprint !== signed.reviewedLeadFingerprint
      || value.jobKey !== signed.jobKey || value.formFingerprint !== signed.formFingerprint
      || value.questionFingerprint !== signed.questionFingerprint
      || value.questionText !== signed.question.question
      || value.capturedAtEpoch !== signed.capturedAtEpoch
      || value.expiresAtEpoch !== signed.expiresAtEpoch
      || value.consentVersion !== signed.consentVersion
      || value.leaseToken !== signed.leaseToken
      || value.snapshotSha256 !== signed.snapshotSha256
      || signedBytes.byteLength > 100_000
      || !verify(null, signedBytes, publicKey,
        Buffer.from(value.signatureBase64, "base64"))
      || !Number.isSafeInteger(now)
      || now < value.capturedAtEpoch || now >= value.expiresAtEpoch
      || value.expiresAtEpoch - value.capturedAtEpoch > MAX_PROMPT_SECONDS) return undefined;
    // The owner has finished the browser task. Its lease and short permit may
    // expire; the durable terminal handoff and immutable capture remain for
    // job-seeker review. A fresh retry must revalidate the employer form.
    const pk = itemKey.pk;
    const read = async (sk: string) => (await this.db.send(new GetCommand({
      TableName: this.table, Key: { pk, sk }, ConsistentRead: true }))).Item;
    const [deleted, runRaw, consent, dispatch, intent] = await Promise.all([
      read("DELETED"), read(`RUN#${runId}`), read(`CONSENT#${runId}`),
      read(`DISPATCH#${runId}`), read(value.jobKey),
    ]);
    const run = runSchema.safeParse(runRaw);
    if (deleted || intent || !run.success || run.data.candidateId !== candidateId
      || run.data.runId !== runId || run.data.subjectId !== value.subjectId
      || run.data.leadId !== value.leadId
      || run.data.jobKey !== value.jobKey || run.data.consentVersion !== value.consentVersion
      || officialJobKey(run.data.job) !== value.jobKey
      || consent?.runId !== runId || consent.version !== value.consentVersion
      || consent.state !== "granted" || consent.scope !== "apply-one-job"
      || dispatch?.candidateId !== candidateId || dispatch.runId !== runId
      || dispatch.state !== "needs_human" || dispatch.handoffStatus !== "needs-human"
      || dispatch.reviewedRetryRunId !== undefined
      || dispatch.handoffLeaseToken !== value.leaseToken
      || !uuid.safeParse(dispatch.handoffArtifactId).success
      || !digest.safeParse(dispatch.handoffSha256).success) return undefined;
    return { candidateId, runId, subjectId: value.subjectId, promptId,
      job: value.job, formFingerprint: value.formFingerprint,
      questionFingerprint: value.questionFingerprint, questionText: value.questionText,
      control: { name: signed.question.name, id: signed.question.id,
        kind: signed.question.kind, inputType: signed.question.inputType,
        multiple: signed.question.multiple, accept: signed.question.accept,
        group: signed.question.group, label: signed.question.label,
        required: signed.question.required,
        choices: signed.question.choices.map(choice => ({ id: choice.id,
          label: choice.label, value: choice.value })) },
      capturedAtEpoch: value.capturedAtEpoch, expiresAtEpoch: value.expiresAtEpoch,
      consentVersion: value.consentVersion, leaseToken: value.leaseToken,
      state: "needs_human" };
  }
}

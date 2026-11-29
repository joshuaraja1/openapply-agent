import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { DynamoFactBackedManifestLedger } from "../src/cloud/aws-fact-backed-manifest-ledger.js";
import { CandidateVault, questionApprovalObjectKey } from "../src/cloud/candidate-vault.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import type { ManifestVersionRecord } from "../src/cloud/fact-backed-form-manifest.js";
import { canonicalQuestionPromptPayload,
  questionSnapshotDigest } from "../src/hosted/aws-question-prompt-store.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const retryRunId = "00000000-0000-4000-8000-000000000002";
const sourceRunId = "00000000-0000-4000-8000-000000000003";
const profileArtifactId = "00000000-0000-4000-8000-000000000004";
const sourceProfileArtifactId = "00000000-0000-4000-8000-000000000005";
const leaseToken = "00000000-0000-4000-8000-000000000006";
const sourceLeaseToken = "00000000-0000-4000-8000-000000000007";
const leadId = "00000000-0000-4000-8000-000000000008";
const promptId = "00000000-0000-4000-8000-000000000009";
const artifactId = "00000000-0000-4000-8000-000000000010";
const answerArtifactId = "00000000-0000-4000-8000-000000000011";
const receiptArtifactId = "00000000-0000-4000-8000-000000000012";
const job = { provider: "greenhouse" as const, employerId: "example", requisitionId: "12345" };
const jobKey = officialJobKey(job);
const postUrl = "https://boards.greenhouse.io/example/jobs/12345/apply";
const formFingerprint = "a".repeat(64);
const questionFingerprint = "b".repeat(64);
const answerSha256 = createHash("sha256").update("Yes").digest("hex");
const now = 1_800_000_000;
const pk = `CANDIDATE#${candidateId}`;
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply:1";
const lead = { leadId, status: "open", jobKey,
  canonicalUrl: "https://job-boards.greenhouse.io/example/jobs/12345",
  sourceKey: "SOURCE#" + "a".repeat(64), expiresAt: now + 100,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: "https://boards-api.greenhouse.io/v1/boards/example/jobs/12345",
    title: "Engineer", company: "example", location: "Remote",
    descriptionText: "Work on software", sourcePublishedAt: null } };
const leadFingerprint = officialLeadReviewFingerprint(lead);
const attester = "arn:aws:iam::123456789012:user/reviewer";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawQuestion = { name: "question_1", id: "question_1", kind: "text",
  inputType: "text", multiple: false, accept: null, group: null,
  label: "Work authorization", question: "Are you authorized to work?",
  required: true, choices: [] };
const embedUrl = "https://job-boards.greenhouse.io/embed/job_app?for=example&token=12345";
const snapshot = { jobKey, embedUrl, postUrl, formFingerprint,
  hiddenNames: [], questions: [{ ...rawQuestion, fingerprint: questionFingerprint }] };
const signedPayload = { candidateId, runId: sourceRunId, subjectId: "user-1",
  leadId, reviewedLeadFingerprint: leadFingerprint,
  promptId, leaseToken: sourceLeaseToken, consentVersion: 1, jobKey,
  embedUrl, postUrl, formFingerprint, snapshotSha256: questionSnapshotDigest(snapshot),
  snapshot, question: rawQuestion, questionFingerprint,
  capturedAtEpoch: now - 100, expiresAtEpoch: now + 100, attestedBy: attester };
const signatureBase64 = sign(null, canonicalQuestionPromptPayload(signedPayload),
  privateKey).toString("base64");
const retryRun = { candidateId, runId: retryRunId, subjectId: "user-1",
  leadId, profileArtifactId, consentVersion: 1, jobKey, job,
  reviewedFromRunId: sourceRunId };
const sourceRun = { ...retryRun, runId: sourceRunId,
  profileArtifactId: sourceProfileArtifactId, reviewedFromRunId: undefined };
const approval = { candidateId, runId: sourceRunId, promptId, jobKey,
  formFingerprint, questionFingerprint, answerSha256, answerArtifactId,
  leaseToken: sourceLeaseToken, consentVersion: 1, useScope: "this-run-only",
  state: "active", version: 1, createdAtEpoch: now - 10 };
const prompt = { candidateId, runId: sourceRunId, promptId, jobKey,
  leadId, reviewedLeadFingerprint: signedPayload.reviewedLeadFingerprint,
  formFingerprint, questionFingerprint, snapshotSha256: signedPayload.snapshotSha256,
  leaseToken: sourceLeaseToken, consentVersion: 1, state: "needs_human",
  attestedBy: attester,
  capturedAtEpoch: now - 100, expiresAtEpoch: now + 100,
  signedPayload, signatureBase64 };

function fixture(overrides: { source?: Record<string, unknown>;
  retry?: Record<string, unknown>; dispatch?: Record<string, unknown>;
  approval?: Record<string, unknown> } = {}) {
  const rows = new Map<string, Record<string, unknown>>([
    [`RUN#${sourceRunId}`, overrides.source ?? sourceRun],
    [`RUN#${retryRunId}`, overrides.retry ?? retryRun],
    [`DISPATCH#${sourceRunId}`, overrides.dispatch ?? { runId: sourceRunId,
      state: "needs_human", reviewedRetryRunId: retryRunId }],
    [`CONSENT#${sourceRunId}`, { runId: sourceRunId, version: 1,
      state: "granted", scope: "apply-one-job" }],
    [`QUESTION_APPROVAL#${sourceRunId}#${promptId}`, overrides.approval ?? approval],
    [`QUESTION_PROMPT#${sourceRunId}#${promptId}`, prompt],
  ]);
  const send = vi.fn(async (command: GetCommand | QueryCommand | TransactWriteCommand) => {
    if (command instanceof GetCommand) return { Item: rows.get(String(command.input.Key?.sk)) };
    if (command instanceof QueryCommand) return { Items: [rows.get(`QUESTION_APPROVAL#${sourceRunId}#${promptId}`)] };
    return {};
  });
  const vault = { read: vi.fn(async () => Buffer.from("reviewed profile")),
    readQuestionApproval: vi.fn(async () => Buffer.from("Yes")),
    putApprovedForm: vi.fn(async () => {}),
    readApprovedFormVerified: vi.fn(async () => Buffer.from(JSON.stringify({
      candidateId, runId: retryRunId, leaseToken, jobKey, leadId,
      consentVersion: 1, postUrl, answers: [{ name: "email", value: "a@example.com" }],
      providerTokens: [], files: [] }))),
    deleteApprovedForm: vi.fn(async () => {}) };
  const ledger = new DynamoFactBackedManifestLedger({ send } as never,
    "openapply-staging-run-ledger", "openapply-staging-entitlements",
    vault as never, new Map([[attester, publicKey.export({ type: "spki",
      format: "pem" }).toString()]]), () => now);
  return { ledger, send, vault, rows };
}

describe("trusted manifest ledger", () => {
  it("accepts only bidirectional reviewed retry links", async () => {
    const { ledger } = fixture();
    expect(await ledger.loadReviewedApprovalSource(candidateId, sourceRunId, retryRunId))
      .toMatchObject({ sourceRunId, reviewedRetryRunId: retryRunId, jobKey,
        sourceProfileArtifactId });
    const wrong = fixture({ dispatch: { runId: sourceRunId, state: "needs_human",
      reviewedRetryRunId: "00000000-0000-4000-8000-000000000012" } });
    expect(await wrong.ledger.loadReviewedApprovalSource(candidateId, sourceRunId,
      retryRunId)).toBeNull();
    const other = fixture({ retry: { ...retryRun, subjectId: "other" } });
    expect(await other.ledger.loadReviewedApprovalSource(candidateId, sourceRunId,
      retryRunId)).toBeNull();
  });

  it("reads the original signed prompt and verifies private answer bytes", async () => {
    const { ledger, vault } = fixture();
    expect(await ledger.loadExactAnswer(candidateId, sourceRunId,
      questionFingerprint)).toMatchObject({ runId: sourceRunId,
      leaseToken: sourceLeaseToken, answer: "Yes", answerSha256 });
    vault.readQuestionApproval.mockResolvedValueOnce(Buffer.from("No"));
    expect(await ledger.loadExactAnswer(candidateId, sourceRunId,
      questionFingerprint)).toBeNull();
    const revoked = fixture({ approval: { ...approval, state: "revoked" } });
    expect(await revoked.ledger.loadExactAnswer(candidateId, sourceRunId,
      questionFingerprint)).toBeNull();
    const tampered = fixture();
    tampered.rows.set(`QUESTION_PROMPT#${sourceRunId}#${promptId}`,
      { ...prompt, signatureBase64: Buffer.alloc(64).toString("base64") });
    expect(await tampered.ledger.loadExactAnswer(candidateId, sourceRunId,
      questionFingerprint)).toBeNull();
  });

  it("reads the purpose-bound encrypted approval from its real vault path", async () => {
    const wrappedKeys = new Map<string, { key: Buffer; context: string }>();
    const objects = new Map<string, Buffer>();
    const vault = new CandidateVault({
      async generate(context) {
        const key = randomBytes(32); const wrapped = randomBytes(32);
        wrappedKeys.set(wrapped.toString("hex"), { key: Buffer.from(key),
          context: JSON.stringify(context) });
        return { plaintext: key, wrapped };
      },
      async unwrap(wrapped, context) {
        const item = wrappedKeys.get(Buffer.from(wrapped).toString("hex"));
        if (!item || item.context !== JSON.stringify(context)) throw new Error("KMS context mismatch");
        return Buffer.from(item.key);
      },
    }, {
      async putCreateOnly(key, body) {
        if (objects.has(key)) throw new Error("Object exists");
        objects.set(key, Buffer.from(body));
      },
      async get(key) {
        const item = objects.get(key);
        if (!item) throw new Error("Object missing");
        return Buffer.from(item);
      },
      async purgeVersions(prefix, exactKey) {
        for (const key of objects.keys()) {
          if (exactKey ? key === prefix : key.startsWith(prefix)) objects.delete(key);
        }
      },
    });
    const answer = Buffer.from("Yes");
    await vault.putQuestionApproval(candidateId, answerArtifactId, answer);
    expect(objects.has(questionApprovalObjectKey(candidateId, answerArtifactId))).toBe(true);
    await expect(vault.read(candidateId, answerArtifactId)).rejects.toThrow();
    const { send } = fixture();
    const reader = new DynamoFactBackedManifestLedger({ send } as never,
      "openapply-staging-run-ledger", "openapply-staging-entitlements", vault,
      new Map([[attester, publicKey.export({ type: "spki", format: "pem" }).toString()]]),
      () => now);
    expect(await reader.loadExactAnswer(candidateId, sourceRunId,
      questionFingerprint)).toMatchObject({ answer: "Yes", answerSha256 });
  });

  it("transactionally checks retry links, prompt, approval, permit, and entitlement revision", async () => {
    const { ledger, send, vault } = fixture();
    vi.spyOn(ledger, "loadCurrentRun").mockResolvedValue({ ...retryRun,
      leaseToken, postUrl, receiptArtifactId });
    vi.spyOn(ledger, "loadExactAnswer").mockResolvedValue({ promptId,
      candidateId, runId: sourceRunId, jobKey, leadId,
      reviewedLeadFingerprint: leadFingerprint, formFingerprint,
      questionFingerprint, leaseToken: sourceLeaseToken,
      consentVersion: 1, state: "active", useScope: "this-run-only",
      answer: "Yes", answerSha256 });
    // The entitlement snapshot reader is injected here to inspect the exact
    // transaction. Production uses DynamoCandidatePlanStatus's double read.
    const plans = (ledger as unknown as { plans: { loadStablePaidRows: Function } }).plans;
    plans.loadStablePaidRows = async () => ({ revision: "00000000-0000-4000-8000-000000000013",
      rows: [{ pk: "SUBJECT#user-1", sk: "ENTITLEMENT#semester#cs_test123",
        record: { kind: "semester", subjectId: "user-1",
          checkoutSessionId: "cs_test123", paymentIntentId: "pi_test123",
          startsAt: "2026-01-01T00:00:00Z", endsAt: "2028-01-01T00:00:00Z",
          revokedAt: null } }] });
    const record: ManifestVersionRecord = { version: 1, artifactId,
      sha256: "d".repeat(64), candidateId, runId: retryRunId,
      subjectId: "user-1", jobKey, leadId, profileArtifactId,
      receiptArtifactId,
      profileSha256: createHash("sha256").update("reviewed profile").digest("hex"),
      formFingerprint, postUrl,
      leaseToken, consentVersion: 1,
      approvedQuestions: [{ promptId, sourceRunId,
        sourceLeaseToken, sourceConsentVersion: 1,
        questionFingerprint, answerSha256,
        reviewedLeadFingerprint: leadFingerprint }] };
    let committed = false;
    const originalRead = (ledger as unknown as { read: Function }).read.bind(ledger);
    (ledger as unknown as { read: Function }).read = async (key: string, sk: string) => {
      if (key === `LEAD#${leadId}` && sk === "VERIFIED") return lead;
      if (sk === `REVIEWED_FORM_ACTION#${retryRunId}`) return { taskDefinitionArn: taskArn,
        reviewedLeadFingerprint: leadFingerprint };
      if (sk === `REAL_SUBMISSION_PERMIT#${retryRunId}`) return { taskDefinitionArn: taskArn,
        approvedAtEpoch: now - 10, expiresAtEpoch: now + 100,
        reviewedLeadFingerprint: leadFingerprint, reviewedPostingUrl: lead.canonicalUrl };
      if (sk === `APPROVED_FORM_MANIFEST#${retryRunId}`) return committed ? record : undefined;
      if (sk === `APPROVED_FORM_ATTEMPT#${retryRunId}`) return {
        ...record, state: committed ? "committed" : "reserved", reservedAtEpoch: now - 10 };
      return originalRead(key, sk);
    };
    await ledger.commitManifestVersion(record);
    const transaction = send.mock.calls.map(([command]) => command)
      .find(command => command instanceof TransactWriteCommand) as TransactWriteCommand;
    const entries = transaction.input.TransactItems ?? [];
    const keys = entries.map(entry => entry.ConditionCheck?.Key?.sk
      ?? entry.Update?.Key?.sk ?? entry.Put?.Item?.sk);
    expect(keys).toContain(`DISPATCH#${sourceRunId}`);
    expect(keys).toContain(`QUESTION_APPROVAL#${sourceRunId}#${promptId}`);
    expect(keys).toContain(`REAL_SUBMISSION_PERMIT#${retryRunId}`);
    expect(entries.find(entry => entry.ConditionCheck?.Key?.sk === jobKey)
      ?.ConditionCheck?.ConditionExpression).toContain("receiptArtifactId=:receipt");
    expect(keys).toContain(`APPROVED_FORM_ATTEMPT#${retryRunId}`);
    expect(keys).toContain(`APPROVED_FORM_MANIFEST#${retryRunId}`);
    expect(entries.some(entry => entry.ConditionCheck?.Key?.sk === "ACCESS_STATE"
      && entry.ConditionCheck.TableName === "openapply-staging-entitlements")).toBe(true);
    const providerTokens = [{ name: "authenticity_token", value: "observed-token" }];
    const files = [{ name: "resume", filename: "resume.pdf",
      contentType: "application/pdf", sha256: "e".repeat(64) }];
    const providerRecord: ManifestVersionRecord = { ...record,
      providerMaterials: { attestationId: "00000000-0000-4000-8000-000000000014",
        sha256: createHash("sha256").update(JSON.stringify({ providerTokens, files }))
          .digest("hex"), fileArtifactId: "00000000-0000-4000-8000-000000000015",
        capturedAtEpoch: now - 10, expiresAtEpoch: now + 100 } };
    vault.readApprovedFormVerified.mockResolvedValueOnce(Buffer.from(JSON.stringify({
      candidateId, runId: retryRunId, leaseToken, jobKey, leadId,
      consentVersion: 1, postUrl, answers: [{ name: "email", value: "a@example.com" }],
      providerTokens, files })));
    await ledger.commitManifestVersion(providerRecord);
    const providerTransaction = send.mock.calls.map(([command]) => command)
      .filter(command => command instanceof TransactWriteCommand).at(-1) as TransactWriteCommand;
    const providerCheck = providerTransaction.input.TransactItems?.find(entry =>
      entry.ConditionCheck?.Key?.sk
        === `PROVIDER_INPUTS#${retryRunId}#${providerRecord.providerMaterials!.attestationId}`)
      ?.ConditionCheck;
    expect(providerCheck?.ConditionExpression).toContain("materialsSha256=:digest");
    expect(providerCheck?.ConditionExpression).toContain("fileArtifactId=:file");
    expect(providerCheck?.ExpressionAttributeValues?.[":file"])
      .toBe(providerRecord.providerMaterials!.fileArtifactId);
    committed = true;
    const originalSend = send.getMockImplementation()!;
    send.mockImplementation(async command => {
      if (command instanceof TransactWriteCommand) {
        throw Object.assign(new Error("response lost after commit"), {
          name: "TransactionCanceledException",
          CancellationReasons: [{ Code: "ConditionalCheckFailed" }],
        });
      }
      return originalSend(command);
    });
    await expect(ledger.commitManifestVersion(record)).resolves.toBeUndefined();
  });

  it("tombstones a stale attempt before deleting its encrypted object", async () => {
    const { ledger, vault, rows, send } = fixture();
    rows.set(`APPROVED_FORM_ATTEMPT#${retryRunId}`, {
      candidateId, runId: retryRunId, artifactId, sha256: "d".repeat(64),
      state: "reserved", reservedAtEpoch: now - 4000 });
    expect(await ledger.reconcileStaleManifestAttempt(candidateId, retryRunId))
      .toBe("cleaned");
    const transaction = send.mock.calls.map(([command]) => command)
      .find(command => command instanceof TransactWriteCommand) as TransactWriteCommand;
    expect(transaction.input.TransactItems?.some(item => item.ConditionCheck?.Key?.sk
      === `APPROVED_FORM_MANIFEST#${retryRunId}`)).toBe(true);
    expect(transaction.input.TransactItems?.some(item => item.Update?.Key?.sk
      === `APPROVED_FORM_ATTEMPT#${retryRunId}`)).toBe(true);
    expect(vault.deleteApprovedForm).toHaveBeenCalledWith(candidateId, retryRunId, artifactId);
  });
});

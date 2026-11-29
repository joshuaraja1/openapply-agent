import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { canonicalQuestionPromptPayload, questionSnapshotDigest, DynamoQuestionPromptStore } from "../src/hosted/aws-question-prompt-store.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const promptId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const reviewer = "arn:aws:iam::123456789012:user/prompt-reviewer";
const job = { provider: "greenhouse" as const, employerId: "example",
  requisitionId: "12345" };
const jobKey = officialJobKey(job);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const question = { name: "question_1", id: "question_1", kind: "text",
  inputType: "text", multiple: false, accept: null, group: null,
  label: "Work authorization", question: "Are you authorized to work?",
  required: true, choices: [] };
const digest = (value: unknown) => createHash("sha256")
  .update(JSON.stringify(value)).digest("hex");
const hiddenNames = ["utf8"];
const formFingerprint = digest({ version: 1, jobKey,
  embedUrl: "https://job-boards.greenhouse.io/embed/job_app?for=example&token=12345",
  postUrl: "https://boards.greenhouse.io/example/jobs/12345/apply",
  hiddenNames, questions: [question] });
const questionFingerprint = digest({ version: 1, formFingerprint, question });
const snapshot = { jobKey,
  embedUrl: "https://job-boards.greenhouse.io/embed/job_app?for=example&token=12345",
  postUrl: "https://boards.greenhouse.io/example/jobs/12345/apply",
  formFingerprint, hiddenNames, questions: [{ ...question, fingerprint: questionFingerprint }] };
const base = {
  candidateId, runId, subjectId: "user-1", promptId, leaseToken,
  consentVersion: 1, jobKey,
  embedUrl: "https://job-boards.greenhouse.io/embed/job_app?for=example&token=12345",
  postUrl: "https://boards.greenhouse.io/example/jobs/12345/apply",
  formFingerprint, snapshotSha256: questionSnapshotDigest(snapshot), snapshot,
  question, questionFingerprint,
  capturedAtEpoch: 1_800_000_000, expiresAtEpoch: 1_800_000_900,
  attestedBy: reviewer,
};
function signed(payload: typeof base = base) {
  return { payload, signatureBase64: sign(null, canonicalQuestionPromptPayload(payload),
    privateKey).toString("base64") };
}
function fixture(overrides: { deleted?: boolean; action?: Record<string, unknown>;
  consent?: Record<string, unknown>; prompt?: Record<string, unknown>;
  lease?: Record<string, unknown>; dispatch?: Record<string, unknown>; now?: number } = {}) {
  const run = { candidateId, runId, subjectId: base.subjectId, jobKey,
    consentVersion: 1, job };
  const action = overrides.action ?? { state: "reviewed", candidateId, runId,
    jobKey, ownerToken: leaseToken, postUrl: base.postUrl, consentVersion: 1,
    reviewedAtEpoch: 1_800_000_000, expiresAtEpoch: 1_800_000_900 };
  const send = vi.fn(async (command: GetCommand | TransactWriteCommand): Promise<unknown> => {
    if (command instanceof GetCommand) {
      const sk = command.input.Key?.sk;
      if (sk === "DELETED") return { Item: overrides.deleted ? { pk: "deleted" } : undefined };
      if (sk === `RUN#${runId}`) return { Item: run };
      if (sk === "LEASE") return { Item: overrides.lease ?? { ownerToken: leaseToken, runId,
        expiresAt: 1_800_000_900 } };
      if (sk === `DISPATCH#${runId}`) return { Item: overrides.dispatch ?? {
        candidateId, runId, state: "needs_human", handoffStatus: "needs-human",
        handoffLeaseToken: leaseToken, handoffArtifactId: promptId,
        handoffSha256: "a".repeat(64) } };
      if (sk === `CONSENT#${runId}`) return { Item: overrides.consent ?? {
        runId, version: 1, state: "granted", scope: "apply-one-job" } };
      if (sk === `QUESTION_PROMPT#${runId}#${promptId}`) return { Item: overrides.prompt };
      if (sk === `REVIEWED_FORM_ACTION#${runId}`) return { Item: action };
      return { Item: undefined };
    }
    return {};
  });
  const store = new DynamoQuestionPromptStore({ send } as unknown as
    Pick<DynamoDBDocumentClient, "send">, "ledger", new Map([
      [reviewer, publicKey.export({ type: "spki", format: "pem" }).toString()],
    ]), () => overrides.now ?? 1_800_000_100);
  return { store, send };
}

describe("trusted question prompt ledger", () => {
  it("requires an independent signature and create-only transaction with all run fences", async () => {
    const { store, send } = fixture();
    await store.createSignedPrompt(signed());
    const tx = send.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0] as TransactWriteCommand;
    expect(tx.input.TransactItems?.map(part => part.ConditionCheck?.Key?.sk
      ?? part.Put?.Item?.sk)).toEqual(["DELETED", `RUN#${runId}`,
      `CONSENT#${runId}`, "LEASE", `REVIEWED_FORM_ACTION#${runId}`,
      `QUESTION_PROMPT#${runId}#${promptId}`]);
    expect(tx.input.TransactItems?.[5]?.Put?.ConditionExpression)
      .toBe("attribute_not_exists(pk)");
    expect(tx.input.TransactItems?.[5]?.Put?.Item).toMatchObject({
      candidateId, runId, subjectId: base.subjectId, promptId, jobKey,
      questionText: question.question, attestedBy: reviewer,
      state: "needs_human" });
  });

  it("rejects unsigned, modified, expired, and mismatched captures before writing", async () => {
    const altered = structuredClone(signed());
    altered.payload.question.question = "Changed question";
    const cases: unknown[] = [base, altered, signed({ ...base,
      questionFingerprint: "c".repeat(64) }), signed({ ...base,
      snapshotSha256: "d".repeat(64) }), signed({ ...base,
      expiresAtEpoch: base.capturedAtEpoch + 3601 })];
    for (const item of cases) {
      const { store, send } = fixture();
      await expect(store.createSignedPrompt(item)).rejects.toThrow();
      expect(send.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    }
  });

  it("rejects deletion and changed reviewed form action", async () => {
    for (const options of [{ deleted: true }, { action: { state: "revoked" } }]) {
      const { store, send } = fixture(options);
      await expect(store.createSignedPrompt(signed())).rejects.toThrow();
      expect(send.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    }
  });




  it("uses canonical signing bytes across property order changes", async () => {
    const attestation = signed();
    const reordered = Object.fromEntries(Object.entries(attestation.payload).reverse()) as typeof base;
    reordered.snapshot = Object.fromEntries(Object.entries(base.snapshot).reverse()) as typeof base.snapshot;
    reordered.question = Object.fromEntries(Object.entries(base.question).reverse()) as typeof base.question;
    attestation.payload = reordered;
    const { store, send } = fixture();
    await store.createSignedPrompt(attestation);
    expect(send.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(true);
  });

  it("recomputes the exact #334 form hash and rejects duplicate question field names", async () => {
    const hiddenChanged = structuredClone(base);
    hiddenChanged.snapshot.hiddenNames = ["changed_hidden"];
    hiddenChanged.snapshotSha256 = questionSnapshotDigest(hiddenChanged.snapshot);
    const duplicateName = structuredClone(base);
    const second = { ...question, label: "Other", question: "Other question?" };
    duplicateName.snapshot.questions.push({ ...second,
      fingerprint: digest({ version: 1, formFingerprint, question: second }) });
    duplicateName.snapshotSha256 = questionSnapshotDigest(duplicateName.snapshot);
    for (const payload of [hiddenChanged, duplicateName]) {
      const { store, send } = fixture();
      await expect(store.createSignedPrompt(signed(payload))).rejects.toThrow();
      expect(send.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    }
  });

  it("reads only a matching current prompt and suppresses stale or deleted rows", async () => {
    const prompt = { pk: `CANDIDATE#${candidateId}`,
      sk: `QUESTION_PROMPT#${runId}#${promptId}`,
      candidateId, runId, subjectId: base.subjectId, promptId, job, jobKey,
      formFingerprint: base.formFingerprint,
      questionFingerprint: base.questionFingerprint, questionText: question.question,
      capturedAtEpoch: base.capturedAtEpoch, expiresAtEpoch: base.expiresAtEpoch,
      consentVersion: 1, state: "needs_human", attestedBy: reviewer,
      snapshotSha256: base.snapshotSha256, leaseToken,
      reviewedFormActionEpoch: base.capturedAtEpoch };
    // The worker has already released its lease at the durable handoff.
    const active = fixture({ prompt, lease: { ownerToken: leaseToken, runId,
      expiresAt: base.capturedAtEpoch } });
    expect(await active.store.loadTrustedPrompt(candidateId, runId, promptId))
      .toMatchObject({ candidateId, runId, promptId, questionText: question.question });
    expect(active.send.mock.calls.filter(([command]) => command instanceof GetCommand)
      .map(([command]) => (command as GetCommand).input.Key?.sk)).not.toContain("LEASE");
    for (const options of [
      { prompt, deleted: true },
      { prompt, consent: { runId, version: 1, state: "revoked", scope: "apply-one-job" } },
      { prompt: { ...prompt, questionText: "" } },
      { prompt, now: base.expiresAtEpoch },
      { prompt, dispatch: { candidateId, runId, state: "launched",
        handoffStatus: "needs-human", handoffLeaseToken: leaseToken,
        handoffArtifactId: promptId, handoffSha256: "a".repeat(64) } },
      { prompt, dispatch: { candidateId, runId, state: "needs_human",
        handoffStatus: "needs-human", handoffLeaseToken: promptId,
        handoffArtifactId: promptId, handoffSha256: "a".repeat(64) } },
      { prompt, dispatch: { candidateId, runId, state: "needs_human",
        handoffStatus: "needs-human", handoffLeaseToken: leaseToken,
        handoffArtifactId: promptId, handoffSha256: "a".repeat(64),
        reviewedRetryRunId: "00000000-0000-4000-8000-000000000099" } },
    ]) {
      const { store } = fixture(options);
      expect(await store.loadTrustedPrompt(candidateId, runId, promptId)).toBeUndefined();
    }
  });

  it("does not retry a changed or duplicate prompt after a conditional collision", async () => {
    const { store, send } = fixture();
    send.mockImplementation(async command => {
      if (command instanceof TransactWriteCommand) throw Object.assign(new Error("collision"),
        { name: "TransactionCanceledException" });
      const sk = (command as GetCommand).input.Key?.sk;
      if (sk === `RUN#${runId}`) return { Item: { candidateId, runId,
        subjectId: base.subjectId, jobKey, consentVersion: 1, job } };
      if (sk === `REVIEWED_FORM_ACTION#${runId}`) return { Item: {
        state: "reviewed", candidateId, runId, jobKey, ownerToken: leaseToken,
        postUrl: base.postUrl, consentVersion: 1, reviewedAtEpoch: base.capturedAtEpoch,
        expiresAtEpoch: base.expiresAtEpoch } };
      return { Item: undefined };
    });
    await expect(store.createSignedPrompt(signed())).rejects.toThrow("collision");
    expect(send.mock.calls.filter(([command]) => command instanceof TransactWriteCommand))
      .toHaveLength(1);
  });
});

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { GetCommand, QueryCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { greenhouseFormFingerprint } from "../src/browser/greenhouse-question-snapshot.js";
import { canonicalQuestionPromptPayload, questionSnapshotDigest, DynamoQuestionPromptStore } from "../src/hosted/aws-question-prompt-store.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const promptId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const leadId = "00000000-0000-4000-8000-000000000005";
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply:1";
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
const lead = { status: "open", leadId, jobKey,
  canonicalUrl: "https://boards.greenhouse.io/example/jobs/12345",
  sourceKey: `SOURCE#${"f".repeat(64)}`, embeddedApplicationUrl: undefined,
  expiresAt: 1_800_000_900, verifiedAtEpoch: 1_800_000_000,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: "https://boards-api.greenhouse.io/v1/boards/example/jobs/12345",
    title: "Engineer", company: "Example", location: null,
    descriptionText: "Build things", sourcePublishedAt: null } };
const leadFingerprint = officialLeadReviewFingerprint(lead);
const base = {
  candidateId, runId, subjectId: "user-1", leadId,
  reviewedLeadFingerprint: leadFingerprint, promptId, leaseToken,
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
function fixture(overrides: { deleted?: boolean; dispatch?: Record<string, unknown>;
  consent?: Record<string, unknown>; prompt?: Record<string, unknown>;
  lease?: Record<string, unknown>; permit?: Record<string, unknown>;
  intent?: boolean; collision?: boolean; now?: number } = {}) {
  const run = { candidateId, runId, subjectId: base.subjectId, leadId, jobKey,
    consentVersion: 1, job };
  const launched = { state: "launched", candidateId, runId };
  const task = { candidateId, runId, state: "started", realSubmission: true,
    taskDefinitionArn: taskArn };
  const permit = overrides.permit ?? { candidateId, runId, state: "approved", jobKey,
    leadId, consentVersion: 1, taskDefinitionArn: taskArn,
    reviewedLeadFingerprint: leadFingerprint,
    reviewedPostingUrl: lead.canonicalUrl, expiresAtEpoch: 1_800_000_900 };
  const send = vi.fn(async (command: GetCommand | TransactWriteCommand): Promise<unknown> => {
    if (command instanceof TransactWriteCommand && overrides.collision) {
      throw Object.assign(new Error("collision"), { name: "TransactionCanceledException" });
    }
    if (command instanceof GetCommand) {
      const sk = command.input.Key?.sk;
      if (sk === "DELETED") return { Item: overrides.deleted ? { pk: "deleted" } : undefined };
      if (sk === `RUN#${runId}`) return { Item: run };
      if (sk === "LEASE") return { Item: overrides.lease ?? { ownerToken: leaseToken, runId,
        expiresAt: 1_800_000_900 } };
      if (sk === `CONSENT#${runId}`) return { Item: overrides.consent ?? {
        runId, version: 1, state: "granted", scope: "apply-one-job" } };
      if (sk === `QUESTION_PROMPT#${runId}#${promptId}`) return { Item: overrides.prompt };
      if (sk === `DISPATCH#${runId}`) return { Item: overrides.dispatch ?? launched };
      if (sk === `TASK#${runId}`) return { Item: task };
      if (sk === `REAL_SUBMISSION_PERMIT#${runId}`) return { Item: permit };
      if (sk === "VERIFIED") return { Item: lead };
      if (sk === jobKey) return { Item: overrides.intent ? { state: "submit_intent" } : undefined };
      return { Item: undefined };
    }
    return {};
  });
  const access = { kind: "subscription" as const, subjectId: base.subjectId,
    subscriptionId: "sub_test", status: "active" as const,
    startsAt: new Date((base.capturedAtEpoch - 3600) * 1000).toISOString(),
    endsAt: new Date((base.capturedAtEpoch + 86400) * 1000).toISOString(),
    settledInvoiceId: "in_test",
    paidThrough: new Date((base.capturedAtEpoch + 86400) * 1000).toISOString() };
  const paidRows = { loadStablePaidRows: vi.fn(async () => ({
    revision: "00000000-0000-4000-8000-000000000011",
    rows: [{ pk: `SUBJECT#${base.subjectId}`, sk: "ENTITLEMENT#subscription#sub_test",
      record: access }],
  })) };
  const store = new DynamoQuestionPromptStore({ send } as unknown as
    Pick<DynamoDBDocumentClient, "send">, "ledger", new Map([
      [reviewer, publicKey.export({ type: "spki", format: "pem" }).toString()],
    ]), paidRows, "entitlements", () => overrides.now ?? 1_800_000_100);
  return { store, send, paidRows };
}

describe("trusted question prompt ledger", () => {
  it.each(["select", "radio", "checkbox"] as const)(
    "projects only signed %s control metadata for the job seeker", async kind => {
      const choices = [{ id: "yes", label: "Yes", value: "yes" },
        { id: "no", label: "No", value: "no" }];
      const selected = { ...question, kind, multiple: kind === "checkbox", choices };
      const changedSnapshot = { ...snapshot, questions: [{ ...selected, fingerprint: "" }] };
      const changedForm = greenhouseFormFingerprint(changedSnapshot);
      const changedQuestion = digest({ version: 1, formFingerprint: changedForm,
        question: selected });
      changedSnapshot.formFingerprint = changedForm;
      changedSnapshot.questions[0]!.fingerprint = changedQuestion;
      const payload = { ...base, question: selected, formFingerprint: changedForm,
        questionFingerprint: changedQuestion, snapshot: changedSnapshot,
        snapshotSha256: questionSnapshotDigest(changedSnapshot) };
      const row = { pk: `CANDIDATE#${candidateId}`,
        sk: `QUESTION_PROMPT#${runId}#${promptId}`, candidateId, runId,
        subjectId: base.subjectId, promptId, job, jobKey,
        formFingerprint: changedForm, questionFingerprint: changedQuestion,
        questionText: selected.question, capturedAtEpoch: base.capturedAtEpoch,
        expiresAtEpoch: base.expiresAtEpoch, consentVersion: 1, state: "needs_human",
        attestedBy: reviewer, snapshotSha256: payload.snapshotSha256,
        leaseToken, leadId, reviewedLeadFingerprint: leadFingerprint,
        signedPayload: payload,
        signatureBase64: signed(payload as unknown as typeof base).signatureBase64 };
      const handoff = { state: "needs_human", handoffStatus: "needs-human", candidateId,
        runId, handoffLeaseToken: leaseToken, handoffArtifactId: promptId,
        handoffSha256: "a".repeat(64) };
      const { store } = fixture({ prompt: row, dispatch: handoff });
      const result = await store.loadTrustedPrompt(candidateId, runId, promptId);
      expect(result?.control).toMatchObject({ kind, required: true, choices });
      expect(JSON.stringify(result)).not.toContain("hiddenNames");
      expect(JSON.stringify(result)).not.toContain("postUrl");
    });
  it("lists only exact-run opaque prompt IDs and rejects forged index rows", async () => {
    const row = { pk: `CANDIDATE#${candidateId}`,
      sk: `QUESTION_PROMPT#${runId}#${promptId}`, candidateId, runId, promptId };
    const { store, send } = fixture();
    send.mockImplementation(async (command) => command instanceof QueryCommand
      ? { Items: [row] } : { Item: undefined });
    expect(await store.listPromptIds(candidateId, runId)).toEqual([promptId]);
    const query = send.mock.calls[0]?.[0] as unknown as QueryCommand;
    expect(query.input).toMatchObject({ ConsistentRead: true,
      ExpressionAttributeValues: { ":pk": `CANDIDATE#${candidateId}`,
        ":prefix": `QUESTION_PROMPT#${runId}#` } });
    send.mockImplementation(async (command) => command instanceof QueryCommand
      ? { Items: [{ ...row, runId: leaseToken }] } : { Item: undefined });
    await expect(store.listPromptIds(candidateId, runId)).rejects.toThrow("index");
  });
  it("requires an independent signature and create-only transaction with all run fences", async () => {
    const { store, send } = fixture();
    await store.createSignedPrompt(signed());
    const tx = send.mock.calls.find(([command]) => command instanceof TransactWriteCommand)?.[0] as TransactWriteCommand;
    expect(tx.input.TransactItems?.map(part => part.ConditionCheck?.Key?.sk
      ?? part.Put?.Item?.sk)).toEqual(["DELETED", `RUN#${runId}`,
      `CONSENT#${runId}`, "LEASE", `DISPATCH#${runId}`,
      `TASK#${runId}`, `REAL_SUBMISSION_PERMIT#${runId}`, "VERIFIED", jobKey,
      "ENTITLEMENT#subscription#sub_test", "ACCESS_STATE",
      `QUESTION_PROMPT#${runId}#${promptId}`]);
    expect(tx.input.TransactItems?.[11]?.Put?.ConditionExpression)
      .toBe("attribute_not_exists(pk)");
    expect(tx.input.TransactItems?.[11]?.Put?.Item).toMatchObject({
      candidateId, runId, subjectId: base.subjectId, promptId, jobKey,
      questionText: question.question, attestedBy: reviewer,
      state: "needs_human", signedPayload: base,
      signatureBase64: signed().signatureBase64 });
  });

  it("rejects unsigned, modified, expired, and mismatched captures before writing", async () => {
    const altered = structuredClone(signed());
    altered.payload.question.question = "Changed question";
    const cases: unknown[] = [base, altered, signed({ ...base,
      questionFingerprint: "c".repeat(64) }), signed({ ...base,
      snapshotSha256: "d".repeat(64) }), signed({ ...base,
      expiresAtEpoch: base.capturedAtEpoch + 7 * 24 * 60 * 60 + 1 })];
    for (const item of cases) {
      const { store, send } = fixture();
      await expect(store.createSignedPrompt(item)).rejects.toThrow();
      expect(send.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    }
  });

  it("rejects deletion, submit intent, lost dispatch, and expired permit", async () => {
    for (const options of [{ deleted: true }, { intent: true },
      { dispatch: { state: "needs_human" } },
      { permit: { expiresAtEpoch: base.capturedAtEpoch } }]) {
      const { store, send } = fixture(options);
      await expect(store.createSignedPrompt(signed())).rejects.toThrow();
      expect(send.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
    }
  });




  it("rejects paid access revocation at capture", async () => {
    const { store, send, paidRows } = fixture();
    paidRows.loadStablePaidRows.mockResolvedValueOnce(null as never);
    await expect(store.createSignedPrompt(signed())).rejects.toThrow("Current paid access unavailable");
    expect(send.mock.calls.some(([command]) => command instanceof TransactWriteCommand)).toBe(false);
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
      snapshotSha256: base.snapshotSha256, leaseToken, leadId,
      reviewedLeadFingerprint: leadFingerprint, signedPayload: base, signatureBase64: signed().signatureBase64 };
    const handoff = { state: "needs_human", handoffStatus: "needs-human", candidateId, runId,
      handoffLeaseToken: leaseToken, handoffArtifactId: promptId,
      handoffSha256: "a".repeat(64) };
    const active = fixture({ prompt, dispatch: handoff });
    expect(await active.store.loadTrustedPrompt(candidateId, runId, promptId))
      .toMatchObject({ candidateId, runId, promptId, questionText: question.question,
        control: { name: question.name, kind: "text", required: true,
          label: question.label, choices: [] } });
    const delayedPayload = { ...base, expiresAtEpoch: base.capturedAtEpoch + 86400 };
    const delayed = fixture({ prompt: { ...prompt,
      expiresAtEpoch: delayedPayload.expiresAtEpoch,
      signedPayload: delayedPayload,
      signatureBase64: signed(delayedPayload).signatureBase64 }, dispatch: handoff,
      now: base.capturedAtEpoch + 3600 });
    expect(await delayed.store.loadTrustedPrompt(candidateId, runId, promptId))
      .toMatchObject({ promptId });
    for (const options of [
      { prompt, dispatch: handoff, deleted: true },
      { prompt, dispatch: handoff, consent: { runId, version: 1, state: "revoked", scope: "apply-one-job" } },
      { prompt: { ...prompt, questionText: "" }, dispatch: handoff },
      { prompt: { ...prompt, questionText: "Forged question" }, dispatch: handoff },
      { prompt: { ...prompt, reviewedLeadFingerprint: "a".repeat(64) },
        dispatch: handoff },
      { prompt: { ...prompt, signatureBase64: Buffer.alloc(64).toString("base64") },
        dispatch: handoff },
      { prompt: { ...prompt, signedPayload: { ...base, promptId: leaseToken } },
        dispatch: handoff },
      { prompt, dispatch: handoff, now: base.expiresAtEpoch },
      { prompt, dispatch: { ...handoff, handoffLeaseToken: promptId } },
      { prompt, dispatch: { ...handoff, state: "launched" } },
      { prompt, dispatch: { ...handoff, handoffStatus: "changed" } },
      { prompt, dispatch: { ...handoff, reviewedRetryRunId: promptId } },
      { prompt, dispatch: handoff, intent: true },
    ]) {
      const { store } = fixture(options);
      expect(await store.loadTrustedPrompt(candidateId, runId, promptId)).toBeUndefined();
    }
  });


  it("rejects a forged row naming an allowed reviewer without signed evidence", async () => {
    const forged = { pk: `CANDIDATE#${candidateId}`,
      sk: `QUESTION_PROMPT#${runId}#${promptId}`,
      candidateId, runId, subjectId: base.subjectId, promptId, job, jobKey,
      formFingerprint: base.formFingerprint,
      questionFingerprint: base.questionFingerprint, questionText: question.question,
      capturedAtEpoch: base.capturedAtEpoch, expiresAtEpoch: base.expiresAtEpoch,
      consentVersion: 1, state: "needs_human", attestedBy: reviewer,
      snapshotSha256: base.snapshotSha256, leaseToken, leadId,
      reviewedLeadFingerprint: leadFingerprint };
    const handoff = { state: "needs_human", handoffStatus: "needs-human", candidateId,
      runId, handoffLeaseToken: leaseToken, handoffArtifactId: promptId,
      handoffSha256: "a".repeat(64) };
    const { store } = fixture({ prompt: forged, dispatch: handoff });
    expect(await store.loadTrustedPrompt(candidateId, runId, promptId)).toBeUndefined();
  });

  it("does not retry a changed or duplicate prompt after a conditional collision", async () => {
    const { store, send } = fixture({ collision: true });
    await expect(store.createSignedPrompt(signed())).rejects.toThrow("collision");
    expect(send.mock.calls.filter(([command]) => command instanceof TransactWriteCommand))
      .toHaveLength(1);
  });
});

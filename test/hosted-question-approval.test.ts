import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";
import { handleQuestionApprovalHttp } from "../src/hosted/question-approval-http.js";
import { approveExactQuestion, type QuestionApprovalPorts,
  type StoredQuestionApproval, type TrustedQuestionPrompt } from "../src/hosted/question-approval.js";

const issuer = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_example";
const subject = "user-1";
const candidateId = candidateIdForSubject(issuer, subject);
const runId = "00000000-0000-4000-8000-000000000001";
const promptId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const fingerprint = "a".repeat(64);
const questionFingerprint = "b".repeat(64);
const prompt: TrustedQuestionPrompt = { candidateId, runId, subjectId: subject,
  promptId, job: { provider: "greenhouse", employerId: "acme", requisitionId: "123" },
  formFingerprint: fingerprint, questionFingerprint,
  questionText: "How many years of paid Python experience do you have?",
  control: { name: "experience", id: "experience", kind: "text", inputType: "text",
    multiple: false, accept: null, group: null, label: "Python experience",
    required: true, choices: [] },
  capturedAtEpoch: 100, expiresAtEpoch: 200, consentVersion: 1, leaseToken,
  state: "needs_human" };
const approval = { runId, promptId, formFingerprint: fingerprint, questionFingerprint,
  answer: "2", acknowledgement: "I reviewed this exact answer for this job" };
const reviewPorts = { listPromptIds: async () => [promptId],
  hasReviewableRun: async () => true };

function ports(options: { prompt?: TrustedQuestionPrompt; consent?: boolean;
  access?: boolean;
  outcome?: "created" | "identical" | "conflict" } = {}) {
  const saved: StoredQuestionApproval[] = [];
  let captured = "";
  let revoked = false;
  const value: QuestionApprovalPorts = {
    loadTrustedPrompt: async () => options.prompt === undefined ? prompt : options.prompt,
    hasCurrentConsent: async () => options.consent !== false,
    hasCurrentAccess: async () => options.access !== false,
    createApproval: async (record, answer) => {
      captured = Buffer.from(answer).toString("utf8");
      saved.push(record);
      return options.outcome ?? "created";
    },
    revokeApproval: async () => { revoked = true; return true; },
  };
  return { value, saved, get captured() { return captured; }, get revoked() { return revoked; } };
}

describe("hosted exact-question approval", () => {
  it("binds an answer to a trusted run, prompt, job, form, and consent version", async () => {
    const store = ports();
    const result = await approveExactQuestion(candidateId, subject, approval, store.value, 150);
    expect(result.created).toBe(true);
    expect(store.captured).toBe("2");
    expect(store.saved[0]).toMatchObject({ candidateId, runId, promptId,
      consentVersion: 1, useScope: "this-run-only", version: 1,
      answerSha256: createHash("sha256").update("2").digest("hex") });
    expect(JSON.stringify(store.saved[0])).not.toContain('"answer":"2"');
  });

  it("fails closed on changed prompt, wrong subject, expiry, and consent loss", async () => {
    const store = ports();
    await expect(approveExactQuestion(candidateId, "other", approval, store.value, 150)).rejects.toThrow();
    await expect(approveExactQuestion(candidateId, subject,
      { ...approval, questionFingerprint: "c".repeat(64) }, store.value, 150)).rejects.toThrow();
    await expect(approveExactQuestion(candidateId, subject, approval, store.value, 200)).rejects.toThrow();
    await expect(approveExactQuestion(candidateId, subject, approval,
      ports({ consent: false }).value, 150)).rejects.toThrow();
    await expect(approveExactQuestion(candidateId, subject, approval,
      ports({ access: false }).value, 150)).rejects.toThrow();
    expect(store.saved).toHaveLength(0);
  });

  it("requires same-origin signed-in requests and never echoes an answer", async () => {
    const store = ports();
    const request = (origin: string, token = "aaa.bbb.ccc") => new Request(
      "https://app.openapplyagent.xyz/api/applications/question-approvals", {
        method: "POST", headers: { origin, authorization: `Bearer ${token}`,
          "content-type": "application/json" }, body: JSON.stringify(approval),
      });
    const deps = { appOrigin: "https://app.openapplyagent.xyz", issuer,
      verifySubject: async () => subject, ports: store.value, nowEpoch: 150,
      ...reviewPorts };
    expect((await handleQuestionApprovalHttp(request("https://evil.example"), deps)).status).toBe(403);
    const ok = await handleQuestionApprovalHttp(request(deps.appOrigin), deps);
    expect(ok.status).toBe(201);
    expect(await ok.text()).not.toContain('"answer"');
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const revoke = await handleQuestionApprovalHttp(new Request(
      "https://app.openapplyagent.xyz/api/applications/question-approvals", {
        method: "DELETE", headers: { origin: deps.appOrigin,
          authorization: "Bearer aaa.bbb.ccc", "content-type": "application/json" },
        body: JSON.stringify({ runId, promptId }),
      }), deps);
    expect(revoke.status).toBe(200);
    expect(store.revoked).toBe(true);
  });

  it("distinguishes an identical retry from a conflicting persisted answer", async () => {
    const request = () => new Request("https://app.openapplyagent.xyz/api/applications/question-approvals", {
      method: "POST", headers: { origin: "https://app.openapplyagent.xyz",
        authorization: "Bearer aaa.bbb.ccc", "content-type": "application/json" },
      body: JSON.stringify(approval),
    });
    const base = { appOrigin: "https://app.openapplyagent.xyz", issuer,
      verifySubject: async () => subject, nowEpoch: 150, ...reviewPorts };
    expect((await handleQuestionApprovalHttp(request(), {
      ...base, ports: ports({ outcome: "identical" }).value })).status).toBe(200);
    expect((await handleQuestionApprovalHttp(request(), {
      ...base, ports: ports({ outcome: "conflict" }).value })).status).toBe(409);
  });

  it("stops a no-length chunked body as soon as it exceeds the limit", async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(3000)); controller.enqueue(new Uint8Array(3000)); },
      cancel() { canceled = true; },
    });
    const request = new Request("https://app.openapplyagent.xyz/api/applications/question-approvals", {
      method: "POST", headers: { origin: "https://app.openapplyagent.xyz",
        authorization: "Bearer aaa.bbb.ccc", "content-type": "application/json" },
      body, duplex: "half",
    } as RequestInit);
    const result = await handleQuestionApprovalHttp(request, {
      appOrigin: "https://app.openapplyagent.xyz", issuer,
      verifySubject: async () => subject, ports: ports().value, nowEpoch: 150,
      ...reviewPorts,
    });
    expect(result.status).toBe(413);
    expect(canceled).toBe(true);
  });

  it("lists opaque prompt IDs and reveals one exact signed-in question", async () => {
    const deps = { appOrigin: "https://app.openapplyagent.xyz", issuer,
      verifySubject: async () => subject, ports: ports().value,
      ...reviewPorts };
    const get = (query: string, origin = deps.appOrigin) => new Request(
      `https://app.openapplyagent.xyz/api/applications/question-approvals?${query}`, {
        headers: { origin, authorization: "Bearer aaa.bbb.ccc" },
      });
    const list = await handleQuestionApprovalHttp(get(`runId=${runId}`), deps);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ runId, promptIds: [promptId] });
    const detail = await handleQuestionApprovalHttp(get(`runId=${runId}&promptId=${promptId}`), deps);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ runId, promptId,
      questionText: prompt.questionText, job: prompt.job,
      control: prompt.control,
      formFingerprint: fingerprint, questionFingerprint });
    expect((await handleQuestionApprovalHttp(get(`runId=${runId}&promptId=${promptId}`,
      "https://evil.example"), deps)).status).toBe(403);
    expect((await handleQuestionApprovalHttp(get(`runId=${runId}&runId=${runId}`), deps)).status).toBe(400);
    expect((await handleQuestionApprovalHttp(get(`runId=${runId}&promptId=${promptId}&extra=1`), deps)).status).toBe(400);
  });

  it.each(["select", "radio", "checkbox"] as const)(
    "returns the signed %s controls and choices without hidden form values", async kind => {
      const choices = [{ id: "yes", label: "Yes", value: "yes" },
        { id: "no", label: "No", value: "no" }];
      const control = { ...prompt.control, kind, multiple: kind === "checkbox", choices };
      const request = new Request(`https://app.openapplyagent.xyz/api/applications/question-approvals?runId=${runId}&promptId=${promptId}`, {
        headers: { origin: "https://app.openapplyagent.xyz", authorization: "Bearer aaa.bbb.ccc" },
      });
      const result = await handleQuestionApprovalHttp(request, {
        appOrigin: "https://app.openapplyagent.xyz", issuer,
        verifySubject: async () => subject, ports: ports({ prompt: { ...prompt, control } }).value,
        ...reviewPorts,
      });
      expect(result.status).toBe(200);
      const body = await result.json() as Record<string, unknown>;
      expect(body.control).toMatchObject({ kind, required: true, choices });
      expect(JSON.stringify(body)).not.toContain("hiddenNames");
    });

  it("does not reveal a prompt for another subject, revoked consent, or unpaid access", async () => {
    const get = new Request(`https://app.openapplyagent.xyz/api/applications/question-approvals?runId=${runId}&promptId=${promptId}`, {
      headers: { origin: "https://app.openapplyagent.xyz", authorization: "Bearer aaa.bbb.ccc" },
    });
    const base = { appOrigin: "https://app.openapplyagent.xyz", issuer,
      verifySubject: async () => subject, ...reviewPorts };
    const other = await handleQuestionApprovalHttp(get, { ...base,
      ports: ports({ prompt: { ...prompt, subjectId: "other" } }).value });
    expect(other.status).toBe(403);
    const noConsent = await handleQuestionApprovalHttp(get, { ...base,
      ports: ports({ consent: false }).value });
    expect(noConsent.status).toBe(403);
    const unpaid = await handleQuestionApprovalHttp(get, { ...base,
      ports: ports({ access: false }).value });
    expect(unpaid.status).toBe(403);
    const wrongRun = await handleQuestionApprovalHttp(get, { ...base, ports: ports().value,
      hasReviewableRun: async () => false });
    expect(wrongRun.status).toBe(403);
  });
});

import { createHash } from "node:crypto";
import { z } from "zod";
import { officialJobKey, type OfficialJobIdentity } from "../cloud/durable-journal.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const inputSchema = z.strictObject({
  runId: uuid,
  promptId: uuid,
  formFingerprint: digest,
  questionFingerprint: digest,
  answer: z.string().min(1).max(2000),
  acknowledgement: z.literal("I reviewed this exact answer for this job"),
});
export type QuestionApprovalInput = z.infer<typeof inputSchema>;

export interface TrustedQuestionPrompt {
  candidateId: string;
  runId: string;
  subjectId: string;
  promptId: string;
  job: OfficialJobIdentity;
  formFingerprint: string;
  questionFingerprint: string;
  questionText: string;
  control: {
    name: string; id: string | null;
    kind: "text" | "textarea" | "select" | "radio" | "checkbox" | "file";
    inputType: string | null; multiple: boolean; accept: string | null;
    group: string | null; label: string; required: boolean;
    choices: readonly { id: string | null; label: string; value: string }[];
  };
  capturedAtEpoch: number;
  expiresAtEpoch: number;
  consentVersion: number;
  leaseToken: string;
  state: "needs_human";
}

export interface StoredQuestionApproval {
  candidateId: string;
  subjectId: string;
  runId: string;
  promptId: string;
  jobKey: string;
  formFingerprint: string;
  questionFingerprint: string;
  answerSha256: string;
  consentVersion: number;
  leaseToken: string;
  useScope: "this-run-only";
  version: 1;
  createdAtEpoch: number;
}

export interface QuestionApprovalPorts {
  /** Must read a trusted browser-owner capture, never a client-written prompt. */
  loadTrustedPrompt(candidateId: string, runId: string, promptId: string): Promise<TrustedQuestionPrompt | undefined>;
  hasCurrentConsent(candidateId: string, runId: string, version: number): Promise<boolean>;
  /** Fail fast on an expired account; the storage transaction also fences paid access. */
  hasCurrentAccess(subjectId: string): Promise<boolean>;
  /** Must encrypt answer and atomically create a run/prompt pointer; no plaintext answer in ledger. */
  /** "identical" requires equality with the persisted identity, scope, consent
   * version, and answer digest. A different existing answer is "conflict". */
  createApproval(record: StoredQuestionApproval, answer: Uint8Array): Promise<"created" | "identical" | "conflict">;
  /** Must tombstone the exact run/prompt approval, preventing a stale manifest read. */
  revokeApproval(candidateId: string, runId: string, promptId: string): Promise<boolean>;
}

export class QuestionApprovalConflictError extends Error {
  constructor() { super("Question approval already differs"); }
}

/** This contract is intentionally unavailable until a trusted prompt capture
 * and encrypted storage port are installed. It never authorizes submission. */
export async function approveExactQuestion(candidateId: string, subjectId: string,
  inputValue: unknown, ports: QuestionApprovalPorts, nowEpoch = Math.floor(Date.now() / 1000)) {
  const input = inputSchema.parse(inputValue);
  const prompt = await ports.loadTrustedPrompt(candidateId, input.runId, input.promptId);
  if (!prompt || prompt.candidateId !== candidateId || prompt.subjectId !== subjectId
    || prompt.runId !== input.runId || prompt.promptId !== input.promptId
    || prompt.state !== "needs_human" || prompt.formFingerprint !== input.formFingerprint
    || prompt.questionFingerprint !== input.questionFingerprint
    || !prompt.questionText.trim() || !uuid.safeParse(prompt.leaseToken).success
    || !Number.isSafeInteger(prompt.consentVersion)
    || prompt.consentVersion < 1 || !Number.isSafeInteger(prompt.capturedAtEpoch)
    || !Number.isSafeInteger(prompt.expiresAtEpoch) || !Number.isSafeInteger(nowEpoch)
    || nowEpoch < prompt.capturedAtEpoch || nowEpoch >= prompt.expiresAtEpoch
    || prompt.expiresAtEpoch - prompt.capturedAtEpoch > 7 * 24 * 60 * 60
    || !await ports.hasCurrentConsent(candidateId, input.runId, prompt.consentVersion)
    || !await ports.hasCurrentAccess(subjectId)) {
    throw new Error("Exact question approval unavailable");
  }
  const answer = Buffer.from(input.answer, "utf8");
  try {
    const record: StoredQuestionApproval = {
      candidateId, subjectId, runId: input.runId, promptId: input.promptId,
      jobKey: officialJobKey(prompt.job), formFingerprint: input.formFingerprint,
      questionFingerprint: input.questionFingerprint,
      answerSha256: createHash("sha256").update(answer).digest("hex"),
      consentVersion: prompt.consentVersion, leaseToken: prompt.leaseToken, useScope: "this-run-only", version: 1,
      createdAtEpoch: nowEpoch,
    };
    const outcome = await ports.createApproval(record, answer);
    if (outcome === "conflict") throw new QuestionApprovalConflictError();
    return { created: outcome === "created", record };
  } finally {
    answer.fill(0);
  }
}

export async function revokeExactQuestion(candidateId: string, inputValue: unknown,
  ports: QuestionApprovalPorts): Promise<boolean> {
  const input = z.strictObject({ runId: uuid, promptId: uuid }).parse(inputValue);
  return ports.revokeApproval(candidateId, input.runId, input.promptId);
}

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { GreenhouseQuestionSnapshot, GreenhouseQuestion } from "../browser/greenhouse-question-snapshot.js";
import { greenhouseFormFingerprint } from "../browser/greenhouse-question-snapshot.js";
import { parseApprovedHostedProfile } from "../hosted/application-facts.js";
import { officialJobKey, type OfficialJobIdentity } from "./durable-journal.js";
import { exactClassicGreenhousePost } from "./reviewed-form-action.js";
import { isExactGreenhouseEmbed } from "../browser/greenhouse-frame.js";
import type { ApprovedEmployerFormManifest } from "./approved-employer-form.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const digest = /^[a-f0-9]{64}$/;
const fieldName = /^[A-Za-z][A-Za-z0-9_\[\].-]{0,127}$/;

export interface FactBackedRun {
  candidateId: string; runId: string; subjectId: string;
  profileArtifactId: string; leaseToken: string; consentVersion: number;
  leadId: string; job: OfficialJobIdentity; postUrl: string;
}

export interface ExactQuestionAnswer {
  promptId: string; questionFingerprint: string; formFingerprint: string;
  candidateId: string; runId: string; jobKey: string; leaseToken: string;
  consentVersion: number; state: "active"; useScope: "this-run-only";
  answer: string; answerSha256: string;
}

export interface FactBackedManifestPorts {
  /** Trusted ledger read. Must reject withdrawn consent, a lost lease, deletion,
   * and a changed reviewed form action. Browser tasks cannot implement this. */
  loadCurrentRun(candidateId: string, runId: string): Promise<FactBackedRun | null>;
  /** Decrypt only the exact artifact bound to RUN. Caller zeroes the bytes. */
  readApprovedProfile(candidateId: string, artifactId: string): Promise<Uint8Array>;
  /** Full independently attested #334 snapshot, not a browser task claim. */
  loadVerifiedSnapshot(candidateId: string, runId: string): Promise<GreenhouseQuestionSnapshot | null>;
  /** Only a current exact-job approval from the private approval store may answer
   * an otherwise unknown question. Return null for revoked or expired approval. */
  loadExactAnswer(candidateId: string, runId: string,
    questionFingerprint: string): Promise<ExactQuestionAnswer | null>;
  /** KMS-encrypted, create-only object under approved-forms/. */
  putEncryptedManifest(candidateId: string, runId: string,
    artifactId: string, bytes: Uint8Array): Promise<void>;
  /** Atomic create-only version row with current RUN, PROFILE, consent, lease,
   * action, and approval conditions. A conflicting version must fail closed. */
  commitManifestVersion(record: ManifestVersionRecord): Promise<void>;
  /** Remove an orphaned encrypted object if the version transaction fails. */
  deleteEncryptedManifest(candidateId: string, runId: string, artifactId: string): Promise<void>;
}

export interface ManifestVersionRecord {
  version: 1; artifactId: string; sha256: string; candidateId: string;
  runId: string; subjectId: string; jobKey: string; leadId: string;
  profileArtifactId: string; profileSha256: string; formFingerprint: string;
  postUrl: string; leaseToken: string; consentVersion: number;
  approvedQuestions: { promptId: string; questionFingerprint: string;
    answerSha256: string }[];
}

/** Only raise this when the ledger confirms that its create transaction did
 * not commit. Network timeouts and unknown commit outcomes must retain the
 * encrypted object so a committed pointer is never broken by cleanup. */
export class ManifestVersionRejectedError extends Error {
  constructor(message = "Manifest version rejected") { super(message); }
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const knownFields: ReadonlyMap<string, "firstName" | "lastName" | "email" | "phone"> = new Map([
  ["first name", "firstName"], ["last name", "lastName"],
  ["email", "email"], ["email address", "email"],
  ["phone", "phone"], ["phone number", "phone"],
] as const);

function knownValue(question: GreenhouseQuestion, fullName: string,
  email: string, phone: string): string | null {
  if (question.kind !== "text" || question.group || question.choices.length) return null;
  const label = normalize(question.label);
  const expected = knownFields.get(label);
  if (!expected) return null;
  // A label alone is insufficient: the field identity must independently agree.
  const name = normalize(question.name.replace(/\[[^\]]+\]/g, match => ` ${match.slice(1, -1)} `));
  if (name !== label && !(expected === "email" && name === "email")
    && !(expected === "phone" && name === "phone")) return null;
  if (expected === "email") return question.inputType === "email" || question.inputType === "text"
    ? email : null;
  if (expected === "phone") return question.inputType === "tel" || question.inputType === "text"
    ? phone : null;
  if (question.inputType !== "text") return null;
  const parts = fullName.trim().split(/\s+/);
  if (parts.length < 2) return null;
  return expected === "firstName" ? parts[0]! : parts.slice(1).join(" ");
}

function validateApprovedAnswer(answer: ExactQuestionAnswer, run: FactBackedRun,
  snapshot: GreenhouseQuestionSnapshot, question: GreenhouseQuestion): boolean {
  if (!uuid.safeParse(answer.promptId).success || !digest.test(answer.answerSha256)
    || answer.candidateId !== run.candidateId || answer.runId !== run.runId
    || answer.jobKey !== snapshot.jobKey || answer.leaseToken !== run.leaseToken
    || answer.consentVersion !== run.consentVersion || answer.state !== "active"
    || answer.useScope !== "this-run-only" || answer.formFingerprint !== snapshot.formFingerprint
    || answer.questionFingerprint !== question.fingerprint || answer.answer.length < 1
    || answer.answer.length > 2000
    || createHash("sha256").update(answer.answer).digest("hex") !== answer.answerSha256) return false;
  if (["file", "checkbox"].includes(question.kind) || question.multiple) return false;
  if (["select", "radio"].includes(question.kind)) {
    return question.choices.some(choice => choice.value === answer.answer && choice.value.length > 0);
  }
  return question.kind === "text" || question.kind === "textarea";
}

/** Trusted owner only. It cannot authorize hidden provider tokens, cookies, or
 * uploads: those require separate, independently captured provenance. */
export async function issueFactBackedFormManifest(candidateId: string, runId: string,
  ports: FactBackedManifestPorts): Promise<ManifestVersionRecord> {
  uuid.parse(candidateId); uuid.parse(runId);
  const run = await ports.loadCurrentRun(candidateId, runId);
  if (!run || run.candidateId !== candidateId || run.runId !== runId
    || !uuid.safeParse(run.profileArtifactId).success || !uuid.safeParse(run.leaseToken).success
    || !Number.isSafeInteger(run.consentVersion) || run.consentVersion < 1
    || !run.subjectId || !run.leadId || run.job.provider !== "greenhouse"
    || !exactClassicGreenhousePost(run.postUrl, run.job.employerId, run.job.requisitionId)) {
    throw new Error("Current exact-job run unavailable");
  }
  const profileBytes = await ports.readApprovedProfile(candidateId, run.profileArtifactId);
  let identity: { fullName: string; email: string; phone: string };
  let profileSha256: string;
  try {
    const profile = parseApprovedHostedProfile(profileBytes, candidateId);
    identity = profile.identity;
    profileSha256 = createHash("sha256").update(profileBytes).digest("hex");
  } finally { profileBytes.fill(0); }
  const snapshot = await ports.loadVerifiedSnapshot(candidateId, runId);
  const jobKey = officialJobKey(run.job);
  if (!snapshot || snapshot.jobKey !== jobKey || snapshot.postUrl !== run.postUrl
    || !isExactGreenhouseEmbed(snapshot.embedUrl, { boardToken: run.job.employerId,
      requisitionId: run.job.requisitionId })
    || snapshot.formFingerprint !== greenhouseFormFingerprint(snapshot)
    || snapshot.questions.length < 1 || snapshot.questions.length > 80
    || snapshot.hiddenNames.length > 0
    || new Set(snapshot.questions.map(question => question.name)).size !== snapshot.questions.length) {
    throw new Error("Complete attested employer form unavailable");
  }
  const answers: { name: string; value: string }[] = [];
  const approvedQuestions: ManifestVersionRecord["approvedQuestions"] = [];
  for (const question of snapshot.questions) {
    if (!fieldName.test(question.name) || !digest.test(question.fingerprint)) {
      throw new Error("Employer form field changed");
    }
    const { fingerprint: _fingerprint, ...rawQuestion } = question;
    const expectedQuestionFingerprint = createHash("sha256").update(JSON.stringify({ version: 1,
      formFingerprint: snapshot.formFingerprint, question: rawQuestion })).digest("hex");
    if (question.fingerprint !== expectedQuestionFingerprint) {
      throw new Error("Employer question fingerprint changed");
    }
    const value = knownValue(question, identity.fullName, identity.email, identity.phone);
    if (value !== null) { answers.push({ name: question.name, value }); continue; }
    const approval = await ports.loadExactAnswer(candidateId, runId, question.fingerprint);
    if (approval && validateApprovedAnswer(approval, run, snapshot, question)) {
      answers.push({ name: question.name, value: approval.answer });
      approvedQuestions.push({ promptId: approval.promptId,
        questionFingerprint: approval.questionFingerprint,
        answerSha256: approval.answerSha256 });
    } else if (question.required) {
      throw new Error("Required employer question needs exact job seeker approval");
    }
  }
  if (answers.length < 1 || answers.length > 100
    || new Set(approvedQuestions.map(item => item.promptId)).size !== approvedQuestions.length) {
    throw new Error("Employer form answers unavailable");
  }
  const manifest: ApprovedEmployerFormManifest = { candidateId, runId,
    leaseToken: run.leaseToken, jobKey, leadId: run.leadId,
    consentVersion: run.consentVersion, postUrl: run.postUrl,
    answers, providerTokens: [], files: [] };
  const bytes = Buffer.from(JSON.stringify(manifest));
  const artifactId = randomUUID();
  const record: ManifestVersionRecord = { version: 1, artifactId,
    sha256: createHash("sha256").update(bytes).digest("hex"), candidateId, runId,
    subjectId: run.subjectId, jobKey, leadId: run.leadId,
    profileArtifactId: run.profileArtifactId, profileSha256,
    formFingerprint: snapshot.formFingerprint, postUrl: run.postUrl,
    leaseToken: run.leaseToken, consentVersion: run.consentVersion, approvedQuestions };
  try {
    await ports.putEncryptedManifest(candidateId, runId, artifactId, bytes);
    try { await ports.commitManifestVersion(record); }
    catch (error) {
      if (error instanceof ManifestVersionRejectedError) {
        await ports.deleteEncryptedManifest(candidateId, runId, artifactId);
      }
      throw error;
    }
    return record;
  } finally { bytes.fill(0); }
}

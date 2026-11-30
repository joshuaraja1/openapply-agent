import { createHash } from "node:crypto";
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
const safeFilename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

/** Create-only trusted owner record, independent of the browser task. Its
 * writer must verify the exact job PDF bytes before attesting a file. */
export interface VerifiedProviderMaterials {
  attestationId: string; candidateId: string; runId: string; jobKey: string;
  leadId: string; leaseToken: string; consentVersion: number;
  postUrl: string; formFingerprint: string;
  capturedAtEpoch: number; expiresAtEpoch: number;
  hiddenValues: { name: string; value: string }[];
  files: { name: string; artifactId: string; filename: string;
    contentType: "application/pdf"; sha256: string; sizeBytes: number }[];
}

export interface FactBackedRun {
  candidateId: string; runId: string; subjectId: string;
  profileArtifactId: string; leaseToken: string; consentVersion: number;
  leadId: string; receiptArtifactId: string; job: OfficialJobIdentity; postUrl: string;
  /** Trusted run-creator value from #348, never from the browser task. */
  reviewedFromRunId?: string;
}

/** Material preparation precedes the one-send JOB intent. */
export type PreIntentMaterialRun = Omit<FactBackedRun, "receiptArtifactId">;

export interface ReviewedApprovalSource {
  candidateId: string; sourceRunId: string; reviewedRetryRunId: string;
  subjectId: string; leadId: string; jobKey: string; consentVersion: number;
  sourceProfileArtifactId: string;
  /** The source dispatch must still be terminal needs_human with its exact
   * reviewedRetryRunId pointer. Current retry consent/lease remain separate. */
  state: "needs_human";
}

export interface ExactQuestionAnswer {
  promptId: string; questionFingerprint: string; formFingerprint: string;
  candidateId: string; runId: string; jobKey: string; leadId: string;
  reviewedLeadFingerprint: string; leaseToken: string;
  consentVersion: number; state: "active"; useScope: "this-run-only";
  answer: string; answerSha256: string;
}

export interface FactBackedManifestPorts {
  /** Trusted ledger read. Must reject withdrawn consent, expired entitlement,
   * a lost lease, deletion, and a changed reviewed form action. Browser tasks
   * cannot implement this. */
  loadCurrentRun(candidateId: string, runId: string): Promise<FactBackedRun | null>;
  /** Independently read source RUN + terminal DISPATCH + source consent and
   * deletion fence. Both directional run pointers must agree. The original
   * prompt and approval remain bound to the source lease. */
  loadReviewedApprovalSource(candidateId: string, sourceRunId: string,
    retryRunId: string): Promise<ReviewedApprovalSource | null>;
  /** Decrypt only the exact artifact bound to RUN. Caller zeroes the bytes. */
  readApprovedProfile(candidateId: string, artifactId: string): Promise<Uint8Array>;
  /** Full independently attested #334 snapshot, not a browser task claim. */
  loadVerifiedSnapshot(candidateId: string, runId: string): Promise<GreenhouseQuestionSnapshot | null>;
  /** Read a current exact-job approval from the private approval store. For a
   * reviewed retry, source-run approval remains bound to its original prompt,
   * consent and lease; never rewrite the approved answer or source metadata. */
  loadExactAnswer(candidateId: string, runId: string,
    questionFingerprint: string): Promise<ExactQuestionAnswer | null>;
  /** Strongly read an independent, create-only attestation. The adapter must
   * never accept a browser-authored hidden value or PDF verification claim. */
  loadVerifiedProviderMaterials?(candidateId: string, runId: string,
    formFingerprint: string): Promise<VerifiedProviderMaterials | null>;
  /** KMS-encrypted, create-only object under approved-forms/. */
  putEncryptedManifest(candidateId: string, runId: string,
    artifactId: string, bytes: Uint8Array): Promise<void>;
  /** Create once before the object upload. Existing requires identical record. */
  reserveManifestAttempt(record: ManifestVersionRecord): Promise<"created" | "existing">;
  /** Verify an existing object after an ambiguous create-only put. */
  readEncryptedManifestVerified(candidateId: string, runId: string,
    artifactId: string, sha256: string): Promise<Uint8Array>;
  /** Atomic create-only version row with current RUN, PROFILE, consent, lease,
   * action, and approval conditions. A conflicting version must fail closed. */
  commitManifestVersion(record: ManifestVersionRecord): Promise<void>;
}

export interface ManifestVersionRecord {
  version: 1; artifactId: string; sha256: string; candidateId: string;
  runId: string; subjectId: string; jobKey: string; leadId: string;
  receiptArtifactId: string;
  profileArtifactId: string; profileSha256: string; formFingerprint: string;
  postUrl: string; leaseToken: string; consentVersion: number;
  approvedQuestions: { promptId: string; sourceRunId: string;
    sourceLeaseToken: string; sourceConsentVersion: number;
    questionFingerprint: string; answerSha256: string;
    reviewedLeadFingerprint: string }[];
  providerMaterials?: { attestationId: string; sha256: string;
    fileArtifactId?: string; capturedAtEpoch: number; expiresAtEpoch: number };
}

/** Only raise this when the ledger confirms that its create transaction did
 * not commit. Network timeouts and unknown commit outcomes must retain the
 * encrypted object so a committed pointer is never broken by cleanup. */
export class ManifestVersionRejectedError extends Error {
  constructor(message = "Manifest version rejected") { super(message); }
}

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const knownFields: ReadonlyMap<string, "email" | "phone"> = new Map([
  ["email", "email"], ["email address", "email"],
  ["phone", "phone"], ["phone number", "phone"],
] as const);

function knownValue(question: GreenhouseQuestion, email: string, phone: string): string | null {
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
  return question.inputType === "tel" || question.inputType === "text" ? phone : null;
}

function validateApprovedAnswer(answer: ExactQuestionAnswer, run: FactBackedRun,
  snapshot: GreenhouseQuestionSnapshot, question: GreenhouseQuestion,
  source: ReviewedApprovalSource | null): boolean {
  const fromCurrentRun = answer.runId === run.runId
    && answer.leaseToken === run.leaseToken
    && answer.consentVersion === run.consentVersion;
  const fromReviewedSource = source !== null
    && answer.runId === source.sourceRunId
    && answer.consentVersion === source.consentVersion
    && uuid.safeParse(answer.leaseToken).success;
  if (!uuid.safeParse(answer.promptId).success || !digest.test(answer.answerSha256)
    || answer.candidateId !== run.candidateId
    || answer.jobKey !== snapshot.jobKey || answer.leadId !== run.leadId
    || !digest.test(answer.reviewedLeadFingerprint)
    || !(fromCurrentRun || fromReviewedSource)
    || answer.state !== "active"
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

/** Trusted owner only. Hidden values and PDF metadata require a separate
 * create-only owner attestation. Cookies remain unsupported. */
export async function issueFactBackedFormManifest(candidateId: string, runId: string,
  ports: FactBackedManifestPorts): Promise<ManifestVersionRecord> {
  uuid.parse(candidateId); uuid.parse(runId);
  const run = await ports.loadCurrentRun(candidateId, runId);
  if (!run || run.candidateId !== candidateId || run.runId !== runId
    || !uuid.safeParse(run.profileArtifactId).success || !uuid.safeParse(run.leaseToken).success
    || !uuid.safeParse(run.receiptArtifactId).success
    || !Number.isSafeInteger(run.consentVersion) || run.consentVersion < 1
    || !run.subjectId || !run.leadId || run.job.provider !== "greenhouse"
    || !exactClassicGreenhousePost(run.postUrl, run.job.employerId, run.job.requisitionId)) {
    throw new Error("Current exact-job run unavailable");
  }
  const jobKey = officialJobKey(run.job);
  let source: ReviewedApprovalSource | null = null;
  if (run.reviewedFromRunId !== undefined) {
    if (!uuid.safeParse(run.reviewedFromRunId).success
      || run.reviewedFromRunId === run.runId) throw new Error("Reviewed retry link unavailable");
    source = await ports.loadReviewedApprovalSource(candidateId,
      run.reviewedFromRunId, runId);
    if (!source || source.candidateId !== candidateId
      || source.sourceRunId !== run.reviewedFromRunId
      || source.reviewedRetryRunId !== runId || source.subjectId !== run.subjectId
      || source.leadId !== run.leadId || source.jobKey !== jobKey
      || source.consentVersion !== run.consentVersion
      || !uuid.safeParse(source.sourceProfileArtifactId).success
      || source.sourceProfileArtifactId === run.profileArtifactId
      || source.state !== "needs_human") {
      throw new Error("Reviewed retry link unavailable");
    }
  }
  const profileBytes = await ports.readApprovedProfile(candidateId, run.profileArtifactId);
  let identity: { email: string; phone: string };
  let profileSha256: string;
  try {
    const profile = parseApprovedHostedProfile(profileBytes, candidateId);
    identity = profile.identity;
    profileSha256 = createHash("sha256").update(profileBytes).digest("hex");
  } finally { profileBytes.fill(0); }
  const snapshot = await ports.loadVerifiedSnapshot(candidateId, runId);
  if (!snapshot || snapshot.jobKey !== jobKey || snapshot.postUrl !== run.postUrl
    || !isExactGreenhouseEmbed(snapshot.embedUrl, { boardToken: run.job.employerId,
      requisitionId: run.job.requisitionId })
    || snapshot.formFingerprint !== greenhouseFormFingerprint(snapshot)
    || snapshot.questions.length < 1 || snapshot.questions.length > 80
    || snapshot.hiddenNames.length > 20
    || new Set(snapshot.hiddenNames).size !== snapshot.hiddenNames.length
    || snapshot.hiddenNames.some(name => !fieldName.test(name)
      || snapshot.questions.some(question => question.name === name))
    || new Set(snapshot.questions.map(question => question.name)).size !== snapshot.questions.length) {
    throw new Error("Complete attested employer form unavailable");
  }
  const answers: { name: string; value: string }[] = [];
  const approvedQuestions: ManifestVersionRecord["approvedQuestions"] = [];
  const fileQuestions = snapshot.questions.filter(question => question.kind === "file");
  if (fileQuestions.length > 1 || fileQuestions.some(question => question.multiple)) {
    throw new Error("Employer upload needs separate review");
  }
  let materials: VerifiedProviderMaterials | null = null;
  if (snapshot.hiddenNames.length || fileQuestions.length) {
    materials = await ports.loadVerifiedProviderMaterials?.(candidateId, runId,
      snapshot.formFingerprint) ?? null;
    const now = Math.floor(Date.now() / 1000);
    if (!materials || !uuid.safeParse(materials.attestationId).success
      || materials.candidateId !== candidateId || materials.runId !== runId
      || materials.jobKey !== jobKey || materials.leadId !== run.leadId
      || materials.leaseToken !== run.leaseToken
      || materials.consentVersion !== run.consentVersion
      || materials.postUrl !== run.postUrl
      || materials.formFingerprint !== snapshot.formFingerprint
      || !Number.isSafeInteger(materials.capturedAtEpoch)
      || !Number.isSafeInteger(materials.expiresAtEpoch)
      || materials.capturedAtEpoch > now || materials.expiresAtEpoch <= now
      || materials.expiresAtEpoch - materials.capturedAtEpoch > 600
      || materials.hiddenValues.length !== snapshot.hiddenNames.length
      || materials.hiddenValues.some((item, index) =>
        item.name !== snapshot.hiddenNames[index]
        || item.value.length < 1 || item.value.length > 4096
        || /[\u0000-\u001f\u007f]/.test(item.value))
      || materials.files.length > 1
      || materials.files.some(item => !uuid.safeParse(item.artifactId).success
        || !fieldName.test(item.name) || !safeFilename.test(item.filename)
        || item.contentType !== "application/pdf" || !digest.test(item.sha256)
        || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 1
        || item.sizeBytes > 2 * 1024 * 1024)) {
      throw new Error("Verified provider materials unavailable");
    }
  }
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
    if (question.kind === "file") {
      if (question.inputType !== "file" || question.choices.length > 0) {
        throw new Error("Employer upload control changed");
      }
      const file = materials?.files.find(item => item.name === question.name);
      if (file && question.accept && !question.accept.split(",").map(value => value.trim())
        .some(value => value === "application/pdf" || value === ".pdf")) {
        throw new Error("Employer upload type changed");
      }
      if (question.required && !file) throw new Error("Verified job PDF unavailable");
      continue;
    }
    const value = knownValue(question, identity.email, identity.phone);
    if (value !== null) { answers.push({ name: question.name, value }); continue; }
    const currentApproval = await ports.loadExactAnswer(candidateId, runId, question.fingerprint);
    const approval = currentApproval ?? (source ? await ports.loadExactAnswer(candidateId,
      source.sourceRunId, question.fingerprint) : null);
    if (approval && validateApprovedAnswer(approval, run, snapshot, question, source)) {
      answers.push({ name: question.name, value: approval.answer });
      approvedQuestions.push({ promptId: approval.promptId,
        sourceRunId: approval.runId, sourceLeaseToken: approval.leaseToken,
        sourceConsentVersion: approval.consentVersion,
        questionFingerprint: approval.questionFingerprint,
        answerSha256: approval.answerSha256,
        reviewedLeadFingerprint: approval.reviewedLeadFingerprint });
    } else if (question.required) {
      throw new Error("Required employer question needs exact job seeker approval");
    }
  }
  if (answers.length < 1 || answers.length > 100
    || answers.length + (materials?.hiddenValues.length ?? 0)
      + (materials?.files.length ?? 0) > 100
    || materials?.files.some(file => !fileQuestions.some(question => question.name === file.name))
    || new Set(approvedQuestions.map(item => item.promptId)).size !== approvedQuestions.length) {
    throw new Error("Employer form answers unavailable");
  }
  const manifest: ApprovedEmployerFormManifest = { candidateId, runId,
    leaseToken: run.leaseToken, jobKey, leadId: run.leadId,
    consentVersion: run.consentVersion, postUrl: run.postUrl,
    answers, providerTokens: materials?.hiddenValues ?? [],
    files: materials?.files.map(({ name, filename, contentType, sha256 }) =>
      ({ name, filename, contentType, sha256 })) ?? [] };
  const providerMaterials = materials ? { attestationId: materials.attestationId,
    sha256: createHash("sha256").update(JSON.stringify({
      providerTokens: manifest.providerTokens, files: manifest.files })).digest("hex"),
    ...(materials.files[0] ? { fileArtifactId: materials.files[0].artifactId } : {}),
    capturedAtEpoch: materials.capturedAtEpoch,
    expiresAtEpoch: materials.expiresAtEpoch } : undefined;
  const bytes = Buffer.from(JSON.stringify(manifest));
  const artifactId = (() => {
    const digest = createHash("sha256").update(JSON.stringify({ candidateId, runId,
      profileSha256, formFingerprint: snapshot.formFingerprint,
      manifestSha256: createHash("sha256").update(bytes).digest("hex") })).digest();
    digest[6] = (digest[6]! & 0x0f) | 0x50;
    digest[8] = (digest[8]! & 0x3f) | 0x80;
    const hex = digest.subarray(0, 16).toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  })();
  const record: ManifestVersionRecord = { version: 1, artifactId,
    sha256: createHash("sha256").update(bytes).digest("hex"), candidateId, runId,
    subjectId: run.subjectId, jobKey, leadId: run.leadId,
    receiptArtifactId: run.receiptArtifactId,
    profileArtifactId: run.profileArtifactId, profileSha256,
    formFingerprint: snapshot.formFingerprint, postUrl: run.postUrl,
    leaseToken: run.leaseToken, consentVersion: run.consentVersion, approvedQuestions,
    ...(providerMaterials ? { providerMaterials } : {}) };
  try {
    const attempt = await ports.reserveManifestAttempt(record);
    if (attempt === "created") {
      try { await ports.putEncryptedManifest(candidateId, runId, artifactId, bytes); }
      catch {
        const existing = await ports.readEncryptedManifestVerified(candidateId,
          runId, artifactId, record.sha256);
        try { if (!Buffer.from(existing).equals(bytes)) throw new Error("Manifest object changed"); }
        finally { existing.fill(0); }
      }
    } else {
      const existing = await ports.readEncryptedManifestVerified(candidateId,
        runId, artifactId, record.sha256);
      try { if (!Buffer.from(existing).equals(bytes)) throw new Error("Manifest object changed"); }
      finally { existing.fill(0); }
    }
    await ports.commitManifestVersion(record);
    return record;
  } finally { bytes.fill(0); }
}

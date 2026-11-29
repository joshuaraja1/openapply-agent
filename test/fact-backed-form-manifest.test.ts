import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { issueFactBackedFormManifest, ManifestVersionRejectedError,
  type FactBackedManifestPorts } from "../src/cloud/fact-backed-form-manifest.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const profileArtifactId = "00000000-0000-4000-8000-000000000003";
const receiptArtifactId = "00000000-0000-4000-8000-000000000011";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const reviewedLeadFingerprint = "a".repeat(64);
const promptId = "00000000-0000-4000-8000-000000000005";
const job = { provider: "greenhouse" as const, employerId: "example", requisitionId: "12345" };
const jobKey = officialJobKey(job);
const embedUrl = "https://job-boards.greenhouse.io/embed/job_app?for=example&token=12345";
const postUrl = "https://boards.greenhouse.io/example/jobs/12345/apply";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const run = { candidateId, runId, subjectId: "user-1", profileArtifactId,
  leaseToken, consentVersion: 1, leadId: "00000000-0000-4000-8000-000000000006",
  receiptArtifactId,
  job, postUrl };
const profile = Buffer.from(JSON.stringify({ version: 1,
  provenance: "candidate-entered-and-reviewed", candidateId,
  applicationProfile: { version: 1, identity: { fullName: "Ada Lovelace",
    location: "London", email: "ada@example.com", phone: "5551234567" },
    authorization: { countries: ["US"], sponsorshipRequiredNowOrFuture: false },
    skills: { general: [] }, education: [], experience: [], projects: [],
    quarantinedClaims: [] } }));
function question(name: string, label: string, required = true) {
  return { name, id: name, kind: "text" as const, inputType: "text",
    multiple: false, accept: null, group: null, label, question: label,
    required, choices: [] };
}
function fileQuestion(name = "resume", required = true) {
  return { name, id: name, kind: "file" as const, inputType: "file",
    multiple: false, accept: "application/pdf", group: null, label: "Resume",
    question: "Resume", required, choices: [] };
}
function snapshot(questions: Array<ReturnType<typeof question> | ReturnType<typeof fileQuestion>>
  = [question("email", "Email")], hiddenNames: string[] = []) {
  const formFingerprint = digest({ version: 1, jobKey, embedUrl, postUrl, hiddenNames, questions });
  return { jobKey, embedUrl, postUrl, hiddenNames, formFingerprint,
    questions: questions.map(item => ({ ...item,
      fingerprint: digest({ version: 1, formFingerprint, question: item }) })) };
}
function fixture(form = snapshot()) {
  const put = vi.fn(async (_candidateId: string, _runId: string,
    _artifactId: string, _bytes: Uint8Array) => {});
  const commit = vi.fn(async (_record: unknown) => {});
  const remove = vi.fn(async (_candidateId: string, _runId: string,
    _artifactId: string) => {});
  const ports: FactBackedManifestPorts = {
    loadCurrentRun: vi.fn(async () => run),
    loadReviewedApprovalSource: vi.fn(async () => null),
    readApprovedProfile: vi.fn(async () => Buffer.from(profile)),
    loadVerifiedSnapshot: vi.fn(async () => form),
    loadExactAnswer: vi.fn(async () => null),
    putEncryptedManifest: put, commitManifestVersion: commit,
    reserveManifestAttempt: vi.fn(async () => "created" as const),
    readEncryptedManifestVerified: vi.fn(async () => Buffer.from("not-needed")),
  };
  return { ports, put, commit, remove };
}

describe("fact-backed form manifest issuer", () => {
  it("issues only exact email facts and binds the profile revision and form", async () => {
    const { ports, put, commit } = fixture();
    const record = await issueFactBackedFormManifest(candidateId, runId, ports);
    expect(record.profileSha256).toBe(createHash("sha256").update(profile).digest("hex"));
    expect(record.profileArtifactId).toBe(profileArtifactId);
    expect(record.formFingerprint).toBe(snapshot().formFingerprint);
    expect(record.postUrl).toBe(postUrl);
    expect(record.leaseToken).toBe(leaseToken);
    expect(commit).toHaveBeenCalledWith(record);
    const bytes = put.mock.calls[0]?.[3] as Uint8Array;
    // Issuer zeroes its plaintext buffer after the trusted store takes it.
    expect([...bytes].every(value => value === 0)).toBe(true);
  });

  it("requires separately reviewed first and last name components", async () => {
    const form = snapshot([question("first_name", "First name"), question("email", "Email")]);
    const { ports, put } = fixture(form);
    await expect(issueFactBackedFormManifest(candidateId, runId, ports))
      .rejects.toThrow("needs exact job seeker approval");
    expect(put).not.toHaveBeenCalled();
  });

  it("requires exact approval for an unknown required answer", async () => {
    const form = snapshot([question("email", "Email"),
      question("question_1", "Are you authorized to work?")]);
    const { ports, put } = fixture(form);
    await expect(issueFactBackedFormManifest(candidateId, runId, ports))
      .rejects.toThrow("needs exact job seeker approval");
    expect(put).not.toHaveBeenCalled();
    ports.loadExactAnswer = vi.fn(async () => ({ promptId,
      candidateId, runId, jobKey, leadId: run.leadId,
      reviewedLeadFingerprint, leaseToken, consentVersion: 1,
      state: "active" as const, useScope: "this-run-only" as const, formFingerprint: form.formFingerprint,
      questionFingerprint: form.questions[1]!.fingerprint,
      answer: "Yes", answerSha256: createHash("sha256").update("Yes").digest("hex") }));
    const record = await issueFactBackedFormManifest(candidateId, runId, ports);
    expect(record.approvedQuestions).toEqual([{ promptId,
      sourceRunId: runId, sourceLeaseToken: leaseToken, sourceConsentVersion: 1,
      questionFingerprint: form.questions[1]!.fingerprint,
      answerSha256: createHash("sha256").update("Yes").digest("hex"),
      reviewedLeadFingerprint }]);
  });

  it("includes only attested hidden values and the exact verified job PDF metadata", async () => {
    const form = snapshot([question("email", "Email"), fileQuestion()],
      ["authenticity_token"]);
    const { ports, put } = fixture(form);
    const fileBytes = Buffer.from("%PDF-1.4\nreviewed job-specific resume\n");
    const materials = { attestationId: "00000000-0000-4000-8000-000000000012",
      candidateId, runId, jobKey, leadId: run.leadId, leaseToken,
      consentVersion: 1, postUrl, formFingerprint: form.formFingerprint,
      capturedAtEpoch: Math.floor(Date.now() / 1000) - 1,
      expiresAtEpoch: Math.floor(Date.now() / 1000) + 300,
      hiddenValues: [{ name: "authenticity_token", value: "provider-token-123" }],
      files: [{ name: "resume", artifactId: "00000000-0000-4000-8000-000000000013",
        filename: "resume.pdf", contentType: "application/pdf" as const,
        sha256: createHash("sha256").update(fileBytes).digest("hex"),
        sizeBytes: fileBytes.byteLength }] };
    ports.loadVerifiedProviderMaterials = vi.fn(async () => materials);
    let saved: Buffer | undefined;
    put.mockImplementationOnce(async (_candidate, _run, _artifact, bytes) => {
      saved = Buffer.from(bytes);
    });
    const record = await issueFactBackedFormManifest(candidateId, runId, ports);
    const manifest = JSON.parse(saved!.toString("utf8"));
    expect(manifest.providerTokens).toEqual(materials.hiddenValues);
    expect(manifest.files).toEqual([{ name: "resume", filename: "resume.pdf",
      contentType: "application/pdf", sha256: materials.files[0]!.sha256 }]);
    expect(record.providerMaterials?.attestationId).toBe(materials.attestationId);
    expect(record.providerMaterials?.fileArtifactId).toBe(materials.files[0]!.artifactId);
    expect(record.providerMaterials?.sha256).toBe(digest({
      providerTokens: manifest.providerTokens, files: manifest.files }));
  });

  it("fails closed for missing or mismatched provider provenance", async () => {
    const form = snapshot([question("email", "Email"), fileQuestion()],
      ["authenticity_token"]);
    const { ports, put } = fixture(form);
    await expect(issueFactBackedFormManifest(candidateId, runId, ports))
      .rejects.toThrow("Verified provider materials unavailable");
    const common = { attestationId: "00000000-0000-4000-8000-000000000012",
      candidateId, runId, jobKey, leadId: run.leadId, leaseToken,
      consentVersion: 1, postUrl, formFingerprint: form.formFingerprint,
      capturedAtEpoch: Math.floor(Date.now() / 1000) - 1,
      expiresAtEpoch: Math.floor(Date.now() / 1000) + 300,
      hiddenValues: [{ name: "authenticity_token", value: "provider-token-123" }],
      files: [{ name: "resume", artifactId: "00000000-0000-4000-8000-000000000013",
        filename: "resume.pdf", contentType: "application/pdf" as const,
        sha256: "a".repeat(64), sizeBytes: 100 }] };
    for (const changed of [
      { ...common, jobKey: "JOB#" + "0".repeat(64) },
      { ...common, hiddenValues: [{ name: "authenticity_token", value: "bad\nvalue" }] },
      { ...common, hiddenValues: [{ name: "unreviewed", value: "provider-token-123" }] },
      { ...common, expiresAtEpoch: Math.floor(Date.now() / 1000) - 1 },
    ]) {
      ports.loadVerifiedProviderMaterials = vi.fn(async () => changed);
      await expect(issueFactBackedFormManifest(candidateId, runId, ports))
        .rejects.toThrow("Verified provider materials unavailable");
    }
    expect(put).not.toHaveBeenCalled();
  });

  it("uses an old exact approval only through both reviewed retry pointers", async () => {
    const oldRunId = "00000000-0000-4000-8000-000000000007";
    const oldLeaseToken = "00000000-0000-4000-8000-000000000008";
    const form = snapshot([question("email", "Email"),
      question("question_1", "Are you authorized to work?")]);
    const { ports } = fixture(form);
    ports.loadCurrentRun = vi.fn(async () => ({ ...run, reviewedFromRunId: oldRunId }));
    const source = { candidateId, sourceRunId: oldRunId, reviewedRetryRunId: runId,
      subjectId: run.subjectId, leadId: run.leadId, jobKey, consentVersion: 1,
      sourceProfileArtifactId: "00000000-0000-4000-8000-000000000010",
      state: "needs_human" as const };
    ports.loadReviewedApprovalSource = vi.fn(async () => source);
    ports.loadExactAnswer = vi.fn(async (_candidateId, sourceRunId, fingerprint) =>
      sourceRunId === oldRunId ? { promptId, candidateId, runId: oldRunId,
        jobKey, leadId: run.leadId, reviewedLeadFingerprint,
        leaseToken: oldLeaseToken, consentVersion: 1, state: "active" as const,
        useScope: "this-run-only" as const, formFingerprint: form.formFingerprint,
        questionFingerprint: fingerprint, answer: "Yes",
        answerSha256: createHash("sha256").update("Yes").digest("hex") } : null);
    const record = await issueFactBackedFormManifest(candidateId, runId, ports);
    expect(record.approvedQuestions).toEqual([{ promptId, sourceRunId: oldRunId,
      sourceLeaseToken: oldLeaseToken, sourceConsentVersion: 1,
      questionFingerprint: form.questions[1]!.fingerprint,
      answerSha256: createHash("sha256").update("Yes").digest("hex"),
      reviewedLeadFingerprint }]);
    ports.loadReviewedApprovalSource = vi.fn(async () => ({ ...source,
      reviewedRetryRunId: "00000000-0000-4000-8000-000000000009" }));
    await expect(issueFactBackedFormManifest(candidateId, runId, ports))
      .rejects.toThrow("Reviewed retry link unavailable");
    ports.loadReviewedApprovalSource = vi.fn(async () => ({ ...source,
      subjectId: "someone-else" }));
    await expect(issueFactBackedFormManifest(candidateId, runId, ports))
      .rejects.toThrow("Reviewed retry link unavailable");
  });

  it("re-snapshots a reviewed retry and rejects a changed required question before writing", async () => {
    const oldRunId = "00000000-0000-4000-8000-000000000007";
    const oldLeaseToken = "00000000-0000-4000-8000-000000000008";
    const oldForm = snapshot([question("email", "Email"),
      question("question_1", "Which location can you work in?")]);
    const changedForm = snapshot([question("email", "Email"),
      question("question_1", "Which locations can you work in without sponsorship?")]);
    const { ports, put, commit } = fixture(changedForm);
    ports.loadCurrentRun = vi.fn(async () => ({ ...run, reviewedFromRunId: oldRunId }));
    ports.loadReviewedApprovalSource = vi.fn(async () => ({ candidateId,
      sourceRunId: oldRunId, reviewedRetryRunId: runId, subjectId: run.subjectId,
      leadId: run.leadId, jobKey, consentVersion: 1,
      sourceProfileArtifactId: "00000000-0000-4000-8000-000000000010",
      state: "needs_human" as const }));
    ports.loadExactAnswer = vi.fn(async (_candidate, sourceRun, fingerprint) =>
      sourceRun === oldRunId && fingerprint === oldForm.questions[1]!.fingerprint
        ? { promptId, candidateId, runId: oldRunId, jobKey, leadId: run.leadId,
          reviewedLeadFingerprint, leaseToken: oldLeaseToken, consentVersion: 1,
          state: "active" as const, useScope: "this-run-only" as const,
          formFingerprint: oldForm.formFingerprint,
          questionFingerprint: oldForm.questions[1]!.fingerprint,
          answer: "Dallas", answerSha256: createHash("sha256").update("Dallas").digest("hex") }
        : null);
    expect(changedForm.formFingerprint).not.toBe(oldForm.formFingerprint);
    await expect(issueFactBackedFormManifest(candidateId, runId, ports))
      .rejects.toThrow("Required employer question needs exact job seeker approval");
    expect(put).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("rejects a cross-job approval, hidden fields, changed fingerprint, and stale commit", async () => {
    const form = snapshot([question("question_1", "Are you authorized to work?")]);
    const bad = fixture(form);
    bad.ports.loadExactAnswer = vi.fn(async () => ({ promptId,
      candidateId, runId, jobKey: "JOB#" + "0".repeat(64),
      leadId: run.leadId, reviewedLeadFingerprint, leaseToken,
      consentVersion: 1, state: "active" as const, useScope: "this-run-only" as const,
      formFingerprint: form.formFingerprint,
      questionFingerprint: form.questions[0]!.fingerprint,
      answer: "Yes", answerSha256: createHash("sha256").update("Yes").digest("hex") }));
    await expect(issueFactBackedFormManifest(candidateId, runId, bad.ports)).rejects.toThrow();
    const hidden = fixture(snapshot([question("email", "Email")], ["authenticity_token"]));
    await expect(issueFactBackedFormManifest(candidateId, runId, hidden.ports))
      .rejects.toThrow("Verified provider materials unavailable");
    const changedForm = snapshot([question("email", "Email")]);
    changedForm.questions[0]!.fingerprint = "0".repeat(64);
    await expect(issueFactBackedFormManifest(candidateId, runId, fixture(changedForm).ports))
      .rejects.toThrow("Employer question fingerprint changed");
    const raced = fixture();
    raced.commit.mockRejectedValue(new ManifestVersionRejectedError("lost lease"));
    await expect(issueFactBackedFormManifest(candidateId, runId, raced.ports)).rejects.toThrow("lost lease");
    expect(raced.remove).not.toHaveBeenCalled();
    const ambiguous = fixture();
    ambiguous.commit.mockRejectedValue(new Error("network timeout"));
    await expect(issueFactBackedFormManifest(candidateId, runId, ambiguous.ports))
      .rejects.toThrow("network timeout");
    expect(ambiguous.remove).not.toHaveBeenCalled();
  });

  it("recovers an ambiguous create-only upload through the durable attempt", async () => {
    const { ports, put, commit } = fixture();
    let stored: Buffer | undefined;
    put.mockImplementationOnce(async (_candidate, _run, _artifact, bytes) => {
      stored = Buffer.from(bytes);
      throw new Error("S3 response lost after create");
    });
    ports.readEncryptedManifestVerified = vi.fn(async () => Buffer.from(stored!));
    const first = await issueFactBackedFormManifest(candidateId, runId, ports);
    expect(commit).toHaveBeenCalledOnce();
    ports.reserveManifestAttempt = vi.fn(async () => "existing" as const);
    const second = await issueFactBackedFormManifest(candidateId, runId, ports);
    expect(second).toEqual(first);
    expect(put).toHaveBeenCalledOnce();
  });
});

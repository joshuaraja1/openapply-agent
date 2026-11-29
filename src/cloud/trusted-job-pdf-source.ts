import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { CandidateProfile } from "../candidate/schema.js";
import { parseApprovedHostedProfile } from "../hosted/application-facts.js";
import { readBundledJakeTemplate } from "../resume/bundled-template.js";
import { createJakeResumeSource, type ResumeSource } from "../resume/jake.js";
import { renderLocalJakePdf } from "../resume/local-tectonic.js";
import type { VerifiedResumeArtifact } from "../resume/verify-pdf.js";
import type { DiscoveredJob } from "../types.js";
import { officialJobKey } from "./durable-journal.js";
import type { FactBackedRun } from "./fact-backed-form-manifest.js";
import { boundJob } from "./hosted-pre-submit-preview.js";
import type { OfficialLeadRow } from "./official-lead-sync.js";
import type { VerifiedJobPdfSource } from "./provider-material-attestation.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";

const MAX_PROVIDER_PDF_BYTES = 2 * 1024 * 1024;

export interface TrustedJobPdfPorts {
  /** The same fail-closed current-run read used by the manifest issuer. */
  loadCurrentRun(candidateId: string, runId: string): Promise<FactBackedRun | null>;
  /** Strong read of the exact current official ATS lead. */
  loadOfficialLead(leadId: string): Promise<OfficialLeadRow | null>;
  /** Decrypt only RUN.profileArtifactId; caller zeroes the returned bytes. */
  readApprovedProfile(candidateId: string, artifactId: string): Promise<Buffer>;
  /** Test seam; deployed use must be renderLocalJakePdf with offline Tectonic. */
  renderResume?(source: ResumeSource, job: DiscoveredJob, candidate: CandidateProfile,
    directory: string): Promise<VerifiedResumeArtifact>;
}

export interface TrustedJobPdfOptions {
  privateRoot: string;
  tectonicBinary: string;
  tectonicCache: string;
  now?: () => Date;
}

function sameRun(left: FactBackedRun, right: FactBackedRun): boolean {
  return left.candidateId === right.candidateId && left.runId === right.runId
    && left.subjectId === right.subjectId
    && left.profileArtifactId === right.profileArtifactId
    && left.leaseToken === right.leaseToken
    && left.consentVersion === right.consentVersion
    && left.leadId === right.leadId
    && left.receiptArtifactId === right.receiptArtifactId
    && left.postUrl === right.postUrl
    && left.reviewedFromRunId === right.reviewedFromRunId
    && officialJobKey(left.job) === officialJobKey(right.job);
}

/** Trusted, still-unwired PDF source for the provider attestation writer.
 * The caller owns and must zero the returned bytes after the create-only
 * encrypted upload. No browser task or HTTP request can supply a PDF digest. */
export async function renderTrustedJobPdf(run: FactBackedRun, ports: TrustedJobPdfPorts,
  options: TrustedJobPdfOptions): Promise<VerifiedJobPdfSource> {
  // The caller and a storage adapter may reuse a mutable object reference.
  // Bind every later read and the returned artifact to this synchronous copy.
  const expected: FactBackedRun = { ...run, job: { ...run.job } };
  if (expected.job.provider !== "greenhouse" || !isAbsolute(options.privateRoot)
    || !isAbsolute(options.tectonicBinary) || !isAbsolute(options.tectonicCache)) {
    throw new Error("Trusted job PDF configuration is unavailable");
  }
  const root = resolve(options.privateRoot);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || await realpath(root) !== root
    || (process.getuid && rootStat.uid !== process.getuid())
    || (process.platform !== "win32" && (rootStat.mode & 0o077) !== 0)) {
    throw new Error("Trusted job PDF root is unsafe");
  }
  const current = await ports.loadCurrentRun(expected.candidateId, expected.runId);
  if (!current || !sameRun(expected, current)) throw new Error("Trusted job PDF run changed");
  const lead = await ports.loadOfficialLead(expected.leadId);
  if (!lead || lead.leadId !== expected.leadId || lead.embeddedApplicationUrl !== undefined) {
    throw new Error("Trusted job PDF official lead is unavailable");
  }
  const now = options.now ?? (() => new Date());
  const job = boundJob(lead, expected.job, now());
  const leadFingerprint = officialLeadReviewFingerprint(lead);
  const profileBytes = await ports.readApprovedProfile(expected.candidateId, expected.profileArtifactId);
  let candidate: CandidateProfile;
  try { candidate = parseApprovedHostedProfile(profileBytes, expected.candidateId); }
  finally { profileBytes.fill(0); }
  const work = await mkdtemp(join(root, "trusted-job-pdf-"));
  // Keep ownership of the plaintext buffer through file close and removal of
  // the temporary work tree. Either operation can fail after a successful read.
  let bytes = Buffer.alloc(0);
  try {
    const source = createJakeResumeSource(await readBundledJakeTemplate(), job, candidate);
    const rendered = await (ports.renderResume ?? ((resume, discovered, profile, directory) =>
      renderLocalJakePdf(resume, discovered, profile, directory, {
        binary: options.tectonicBinary, cacheDirectory: options.tectonicCache,
      })))(source, job, candidate, work);
    const path = resolve(rendered.path);
    if (path === work || !path.startsWith(`${work}${sep}`)
      || rendered.jobId !== job.id || rendered.sourceFingerprint !== source.fingerprint
      || !/^[a-f0-9]{64}$/.test(rendered.pdfSha256)) {
      throw new Error("Trusted job PDF verification belongs to another run");
    }
    // O_NOFOLLOW closes the lstat/readFile path-swap gap. The work directory
    // and its parent are private, so another principal cannot rename them.
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const file = await handle.stat();
      if (!file.isFile() || file.size < 100 || file.size > MAX_PROVIDER_PDF_BYTES) {
        throw new Error("Trusted job PDF file is unavailable");
      }
      bytes = Buffer.alloc(file.size);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
        if (bytesRead === 0) throw new Error("Trusted job PDF changed during read");
        offset += bytesRead;
      }
      const extra = await handle.read(Buffer.alloc(1), 0, 1, bytes.byteLength);
      const after = await handle.stat();
      if (extra.bytesRead !== 0 || after.size !== file.size) {
        throw new Error("Trusted job PDF changed during read");
      }
    } finally { await handle.close(); }
    if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-"
      || createHash("sha256").update(bytes).digest("hex") !== rendered.pdfSha256) {
      throw new Error("Trusted job PDF changed after verification");
    }
    const [stillCurrent, stillLead] = await Promise.all([
      ports.loadCurrentRun(expected.candidateId, expected.runId),
      ports.loadOfficialLead(expected.leadId),
    ]);
    if (!stillCurrent || !sameRun(expected, stillCurrent) || !stillLead
      || stillLead.leadId !== expected.leadId
      || stillLead.embeddedApplicationUrl !== undefined
      || officialLeadReviewFingerprint(stillLead) !== leadFingerprint) {
      throw new Error("Trusted job PDF run or lead changed during render");
    }
    boundJob(stillLead, expected.job, now());
    const result = { candidateId: expected.candidateId, runId: expected.runId,
      jobKey: officialJobKey(expected.job), leadId: expected.leadId,
      profileArtifactId: expected.profileArtifactId,
      filename: "resume.pdf", sha256: rendered.pdfSha256, bytes };
    // Transfer buffer ownership only after cleanup succeeds. A failed rm
    // must not discard the result while leaving its plaintext allocated.
    await rm(work, { recursive: true, force: true });
    return result;
  } catch (error) {
    bytes.fill(0);
    // Preserve the primary failure while still attempting to remove secrets.
    await rm(work, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

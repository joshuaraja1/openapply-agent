import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const idSchema = z.uuid();
const envelopeSchema = z.strictObject({
  version: z.literal(1),
  candidateId: idSchema,
  artifactId: idSchema,
  wrappedKey: z.string(),
  nonce: z.string(),
  tag: z.string(),
  ciphertext: z.string(),
});

const MAX_PLAINTEXT_BYTES = 64 * 1024 * 1024;
const MAX_ENVELOPE_BYTES = 90 * 1024 * 1024;
const MAX_RECEIPT_ENVELOPE_BYTES = 32 * 1024;
const MAX_APPROVED_FORM_PLAINTEXT_BYTES = 128 * 1024;
const MAX_APPROVED_FORM_ENVELOPE_BYTES = 192 * 1024;

export interface DataKeyPort {
  generate(context: Record<string, string>): Promise<{ plaintext: Uint8Array; wrapped: Uint8Array }>;
  unwrap(wrapped: Uint8Array, context: Record<string, string>): Promise<Uint8Array>;
}

export interface ArtifactStorePort {
  /** Atomic create; reject if this artifact ID already has a current object. */
  putCreateOnly(key: string, body: Uint8Array): Promise<void>;
  get(key: string, maxBytes?: number): Promise<Uint8Array>;
  /** Permanently remove all versions, including delete markers, under this prefix. */
  purgeVersions(prefix: string, exactKey: boolean): Promise<void>;
}

function canonicalId(id: string): string {
  const parsed = idSchema.parse(id);
  if (parsed !== parsed.toLowerCase()) throw new Error("Cloud candidate and artifact IDs must be lowercase UUIDs");
  return parsed;
}

export function candidatePrefix(candidateId: string): string {
  return `candidates/${canonicalId(candidateId)}/`;
}

export function artifactObjectKey(candidateId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}artifacts/${canonicalId(artifactId)}`;
}

/** Trusted question capture only. Browser artifact grants exclude this prefix. */
export function questionApprovalObjectKey(candidateId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}question-approvals/${canonicalId(artifactId)}`;
}

/** Browser workers may create receipts here but cannot write reviewed inputs. */
export function receiptObjectKey(candidateId: string, runId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}runs/${canonicalId(runId)}/receipts/${canonicalId(artifactId)}`;
}

/** An encrypted browser checkpoint is scoped to one run, not a reusable profile. */
export function handoffObjectKey(candidateId: string, runId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}runs/${canonicalId(runId)}/handoffs/${canonicalId(artifactId)}`;
}

/** Trusted account service only. Browser task grants must exclude this prefix. */
export function siteSessionObjectKey(candidateId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}site-sessions/${canonicalId(artifactId)}`;
}

/** Never grant browser-task IAM write access to this prefix. */
export function approvedFormObjectKey(candidateId: string, runId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}runs/${canonicalId(runId)}/approved-forms/${canonicalId(artifactId)}`;
}

/** Trusted owner only. Browser artifact grants must exclude both prefixes. */
export function providerInputsObjectKey(candidateId: string, runId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}runs/${canonicalId(runId)}/provider-inputs/${canonicalId(artifactId)}`;
}

export function verifiedJobPdfObjectKey(candidateId: string, runId: string, artifactId: string): string {
  return `${candidatePrefix(candidateId)}runs/${canonicalId(runId)}/verified-job-pdfs/${canonicalId(artifactId)}`;
}

function encryptionContext(candidateId: string, artifactId: string,
  purpose?: "question-approval" | "provider-inputs" | "verified-job-pdf" | "site-session"): Record<string, string> {
  return { application: "openapply", version: "1", candidateId, artifactId,
    ...(purpose ? { purpose } : {}) };
}

function aad(candidateId: string, artifactId: string,
  purpose?: "question-approval" | "provider-inputs" | "verified-job-pdf" | "site-session"): Buffer {
  return Buffer.from(`openapply:v1:${candidateId}:${artifactId}${purpose ? `:${purpose}` : ""}`, "utf8");
}

function decodeBase64(value: string, maxBytes: number): Buffer {
  if (value.length > Math.ceil(maxBytes / 3) * 4 + 4) throw new Error("Encrypted artifact field is oversized");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length > maxBytes || bytes.toString("base64") !== value) {
    throw new Error("Encrypted artifact field is malformed");
  }
  return bytes;
}

/** The caller owns and must zero the plaintext returned by read(). */
export class CandidateVault {
  constructor(private readonly keys: DataKeyPort, private readonly objects: ArtifactStorePort) {}

  async put(candidateIdInput: string, artifactIdInput: string, plaintext: Uint8Array): Promise<void> {
    return this.putAtKey(candidateIdInput, artifactIdInput, plaintext, artifactObjectKey);
  }

  /** Trusted writer only; never store reviewed answers through put(). */
  async putQuestionApproval(candidateId: string, artifactId: string,
    plaintext: Uint8Array): Promise<void> {
    if (plaintext.byteLength < 1 || plaintext.byteLength > 8_000) {
      throw new Error("Question approval answer exceeds the staging size limit");
    }
    return this.putAtKey(candidateId, artifactId, plaintext, questionApprovalObjectKey,
      "question-approval");
  }

  async putReceipt(candidateIdInput: string, runId: string, artifactIdInput: string,
    plaintext: Uint8Array): Promise<void> {
    return this.putAtKey(candidateIdInput, artifactIdInput, plaintext,
      (candidateId, artifactId) => receiptObjectKey(candidateId, runId, artifactId));
  }

  async putHandoff(candidateIdInput: string, runId: string, artifactIdInput: string,
    plaintext: Uint8Array): Promise<void> {
    return this.putAtKey(candidateIdInput, artifactIdInput, plaintext,
      (candidateId, artifactId) => handoffObjectKey(candidateId, runId, artifactId));
  }

  /** Trusted, opt-in account writer only. This object is not a run handoff. */
  async putSiteSession(candidateId: string, artifactId: string,
    plaintext: Uint8Array): Promise<void> {
    if (plaintext.byteLength < 1 || plaintext.byteLength > 128 * 1024) {
      throw new Error("Site session exceeds the size limit");
    }
    return this.putAtKey(candidateId, artifactId, plaintext, siteSessionObjectKey, "site-session");
  }

  /** Trusted reviewer only. The encrypted manifest may include provider tokens
   * and cookies and must not be exposed through the browser artifact broker. */
  async putApprovedForm(candidateId: string, runId: string, artifactId: string,
    plaintext: Uint8Array): Promise<void> {
    if (plaintext.byteLength < 1 || plaintext.byteLength > MAX_APPROVED_FORM_PLAINTEXT_BYTES) {
      throw new Error("Approved form manifest exceeds the staging size limit");
    }
    return this.putAtKey(candidateId, artifactId, plaintext,
      (id, formId) => approvedFormObjectKey(id, runId, formId));
  }

  async putProviderInputs(candidateId: string, runId: string, artifactId: string,
    plaintext: Uint8Array): Promise<void> {
    if (plaintext.byteLength < 1 || plaintext.byteLength > 128 * 1024) {
      throw new Error("Provider input attestation exceeds the staging size limit");
    }
    return this.putAtKey(candidateId, artifactId, plaintext,
      (id, inputId) => providerInputsObjectKey(id, runId, inputId), "provider-inputs");
  }

  async putVerifiedJobPdf(candidateId: string, runId: string, artifactId: string,
    pdf: Uint8Array): Promise<void> {
    if (pdf.byteLength < 100 || pdf.byteLength > 2 * 1024 * 1024
      || Buffer.from(pdf.subarray(0, 5)).toString("ascii") !== "%PDF-") {
      throw new Error("Verified job PDF bytes unavailable");
    }
    return this.putAtKey(candidateId, artifactId, pdf,
      (id, fileId) => verifiedJobPdfObjectKey(id, runId, fileId), "verified-job-pdf");
  }

  private async putAtKey(candidateIdInput: string, artifactIdInput: string, plaintext: Uint8Array,
    objectKey: (candidateId: string, artifactId: string) => string,
    purpose?: "question-approval" | "provider-inputs" | "verified-job-pdf" | "site-session"): Promise<void> {
    const candidateId = canonicalId(candidateIdInput);
    const artifactId = canonicalId(artifactIdInput);
    if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) throw new Error("Artifact exceeds the staging size limit");
    const context = encryptionContext(candidateId, artifactId, purpose);
    const dataKey = await this.keys.generate(context);
    try {
      if (dataKey.plaintext.byteLength !== 32 || dataKey.wrapped.byteLength === 0) {
        throw new Error("KMS returned an invalid data key");
      }
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", dataKey.plaintext, nonce);
      cipher.setAAD(aad(candidateId, artifactId, purpose));
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const body = Buffer.from(JSON.stringify({
        version: 1,
        candidateId,
        artifactId,
        wrappedKey: Buffer.from(dataKey.wrapped).toString("base64"),
        nonce: nonce.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      }));
      await this.objects.putCreateOnly(objectKey(candidateId, artifactId), body);
    } finally {
      dataKey.plaintext.fill(0);
    }
  }

  async read(candidateIdInput: string, artifactIdInput: string): Promise<Buffer> {
    return this.readAtKey(candidateIdInput, artifactIdInput, artifactObjectKey);
  }

  /** Trusted approval consumer only. Caller must zero the returned buffer. */
  async readQuestionApproval(candidateId: string, artifactId: string): Promise<Buffer> {
    const plaintext = await this.readAtKey(candidateId, artifactId,
      questionApprovalObjectKey, 16_000, "question-approval");
    if (plaintext.byteLength < 1 || plaintext.byteLength > 8_000) {
      plaintext.fill(0);
      throw new Error("Question approval answer exceeds the staging size limit");
    }
    return plaintext;
  }

  /** Trusted verifier only: read the exact reserved receipt before its digest
   * has been committed. The caller must zero the returned plaintext. */
  async readReceipt(candidateId: string, runId: string, artifactId: string): Promise<Buffer> {
    return this.readAtKey(candidateId, artifactId,
      (id, receiptId) => receiptObjectKey(id, runId, receiptId), MAX_RECEIPT_ENVELOPE_BYTES);
  }

  /** For trusted receipt display/export readers: compare plaintext with the
   * confirmed durable journal digest before exposing it to a candidate. */
  async readReceiptVerified(candidateId: string, runId: string, artifactId: string,
    confirmedSha256: string): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/.test(confirmedSha256)) throw new Error("Confirmed receipt digest unavailable");
    const plaintext = await this.readAtKey(candidateId, artifactId,
      (id, receiptId) => receiptObjectKey(id, runId, receiptId));
    const actual = createHash("sha256").update(plaintext).digest();
    if (!timingSafeEqual(actual, Buffer.from(confirmedSha256, "hex"))) {
      plaintext.fill(0);
      throw new Error("Confirmed receipt digest mismatch");
    }
    return plaintext;
  }

  /** Callers must zero the returned buffer after restoring the browser state. */
  async readHandoffVerified(candidateId: string, runId: string, artifactId: string,
    expectedSha256: string): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error("Handoff digest unavailable");
    const plaintext = await this.readAtKey(candidateId, artifactId,
      (id, handoffId) => handoffObjectKey(id, runId, handoffId));
    const actual = createHash("sha256").update(plaintext).digest();
    if (!timingSafeEqual(actual, Buffer.from(expectedSha256, "hex"))) {
      plaintext.fill(0);
      throw new Error("Handoff digest mismatch");
    }
    return plaintext;
  }

  /** Trusted account reader only. Caller must zero returned plaintext. */
  async readSiteSession(candidateId: string, artifactId: string): Promise<Buffer> {
    const bytes = await this.readAtKey(candidateId, artifactId, siteSessionObjectKey,
      192 * 1024, "site-session");
    if (bytes.byteLength < 1 || bytes.byteLength > 128 * 1024) {
      bytes.fill(0);
      throw new Error("Site session exceeds the size limit");
    }
    return bytes;
  }

  /** Trusted capture identity only. Caller must zero the returned buffer. */
  async readApprovedFormVerified(candidateId: string, runId: string, artifactId: string,
    expectedSha256: string): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error("Approved form digest unavailable");
    const plaintext = await this.readAtKey(candidateId, artifactId,
      (id, formId) => approvedFormObjectKey(id, runId, formId),
      MAX_APPROVED_FORM_ENVELOPE_BYTES);
    if (plaintext.byteLength < 1 || plaintext.byteLength > MAX_APPROVED_FORM_PLAINTEXT_BYTES
      || !timingSafeEqual(createHash("sha256").update(plaintext).digest(),
        Buffer.from(expectedSha256, "hex"))) {
      plaintext.fill(0);
      throw new Error("Approved form digest mismatch");
    }
    return plaintext;
  }

  /** Trusted reader only. The caller must zero the returned plaintext. */
  async readProviderInputs(candidateId: string, runId: string, artifactId: string): Promise<Buffer> {
    const bytes = await this.readAtKey(candidateId, artifactId,
      (id, inputId) => providerInputsObjectKey(id, runId, inputId),
      MAX_APPROVED_FORM_ENVELOPE_BYTES, "provider-inputs");
    if (bytes.byteLength < 1 || bytes.byteLength > 128 * 1024) {
      bytes.fill(0); throw new Error("Provider input attestation is oversized");
    }
    return bytes;
  }

  async readVerifiedJobPdf(candidateId: string, runId: string, artifactId: string,
    expectedSha256: string): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error("Verified job PDF digest unavailable");
    const bytes = await this.readAtKey(candidateId, artifactId,
      (id, fileId) => verifiedJobPdfObjectKey(id, runId, fileId),
      3 * 1024 * 1024, "verified-job-pdf");
    if (bytes.byteLength < 100 || bytes.byteLength > 2 * 1024 * 1024
      || bytes.subarray(0, 5).toString("ascii") !== "%PDF-"
      || !timingSafeEqual(createHash("sha256").update(bytes).digest(),
        Buffer.from(expectedSha256, "hex"))) {
      bytes.fill(0); throw new Error("Verified job PDF digest mismatch");
    }
    return bytes;
  }

  private async readAtKey(candidateIdInput: string, artifactIdInput: string,
    objectKey: (candidateId: string, artifactId: string) => string,
    maxEnvelopeBytes = MAX_ENVELOPE_BYTES,
    purpose?: "question-approval" | "provider-inputs" | "verified-job-pdf" | "site-session"): Promise<Buffer> {
    const candidateId = canonicalId(candidateIdInput);
    const artifactId = canonicalId(artifactIdInput);
    const bytes = await this.objects.get(objectKey(candidateId, artifactId), maxEnvelopeBytes);
    if (bytes.byteLength > maxEnvelopeBytes) throw new Error("Encrypted artifact exceeds the staging size limit");
    const envelope = envelopeSchema.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
    if (envelope.candidateId !== candidateId || envelope.artifactId !== artifactId) {
      throw new Error("Encrypted artifact identity does not match requested candidate and artifact");
    }
    const nonce = decodeBase64(envelope.nonce, 12);
    const tag = decodeBase64(envelope.tag, 16);
    const wrapped = decodeBase64(envelope.wrappedKey, 8192);
    const ciphertext = decodeBase64(envelope.ciphertext, MAX_PLAINTEXT_BYTES);
    if (nonce.length !== 12 || tag.length !== 16 || wrapped.length === 0) {
      throw new Error("Encrypted artifact header is malformed");
    }
    const key = await this.keys.unwrap(wrapped, encryptionContext(candidateId, artifactId, purpose));
    try {
      if (key.byteLength !== 32) throw new Error("KMS returned an invalid data key");
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(aad(candidateId, artifactId, purpose));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } finally {
      key.fill(0);
    }
  }

  async restoreToPrivateTemp(candidateId: string, artifactId: string): Promise<{
    path: string;
    cleanup(): Promise<void>;
  }> {
    const plaintext = await this.read(candidateId, artifactId);
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(tmpdir(), "openapply-cloud-restore-"));
      const path = join(directory, "artifact");
      await writeFile(path, plaintext, { flag: "wx", mode: 0o600 });
      const privateDirectory = directory;
      return { path, cleanup: () => rm(privateDirectory, { recursive: true, force: true }) };
    } catch (error) {
      if (directory) await rm(directory, { recursive: true, force: true });
      throw error;
    } finally {
      plaintext.fill(0);
    }
  }

  async deleteArtifact(candidateId: string, artifactId: string): Promise<void> {
    await this.objects.purgeVersions(artifactObjectKey(candidateId, artifactId), true);
  }

  async deleteQuestionApproval(candidateId: string, artifactId: string): Promise<void> {
    await this.objects.purgeVersions(questionApprovalObjectKey(candidateId, artifactId), true);
  }

  /** Revocation must first tombstone the account registry and stop active tasks. */
  async deleteSiteSession(candidateId: string, artifactId: string): Promise<void> {
    await this.objects.purgeVersions(siteSessionObjectKey(candidateId, artifactId), true);
  }

  /** Trusted manifest issuer rollback only. Browser tasks must not receive a
   * delete grant for reviewed inputs. */
  async deleteApprovedForm(candidateId: string, runId: string, artifactId: string): Promise<void> {
    await this.objects.purgeVersions(approvedFormObjectKey(candidateId, runId, artifactId), true);
  }

  /** Caller must first stop candidate workers and revoke writes. */
  async deleteCandidate(candidateId: string): Promise<void> {
    await this.objects.purgeVersions(candidatePrefix(candidateId), false);
  }
}

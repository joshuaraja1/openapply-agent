import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { greenhouseFormFingerprint } from "../src/browser/greenhouse-question-snapshot.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { canonicalProviderCapture, issueProviderMaterialAttestation,
  type ProviderCapturePayload, type ProviderMaterialWriterPorts } from "../src/cloud/provider-material-attestation.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leadId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const profileArtifactId = "00000000-0000-4000-8000-000000000005";
const receiptArtifactId = "00000000-0000-4000-8000-000000000006";
const job = { provider: "greenhouse" as const, employerId: "example", requisitionId: "12345" };
const jobKey = officialJobKey(job);
const postUrl = "https://boards.greenhouse.io/example/jobs/12345/apply";
const embedUrl = "https://job-boards.greenhouse.io/embed/job_app?for=example&token=12345";
const now = 1_800_000_000;
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const trusted = new Map([["owner-1", publicKey.export({ type: "spki", format: "pem" }).toString()]]);
const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 42)]);
const pdfSha256 = createHash("sha256").update(pdf).digest("hex");
const run = { candidateId, runId, subjectId: "user-1", profileArtifactId,
  leaseToken, consentVersion: 1, leadId, receiptArtifactId, job, postUrl };

function fixture(includePdf = true) {
  const rendererBytes: Buffer[] = [];
  const questions = includePdf ? [{ name: "resume", id: "resume", kind: "file" as const,
    inputType: "file", multiple: false, accept: "application/pdf", group: null,
    label: "Resume", question: "Resume", required: true, choices: [],
    fingerprint: "a".repeat(64) }] : [];
  const snapshot = { jobKey, embedUrl, postUrl, hiddenNames: ["authenticity_token"],
    questions, formFingerprint: "" };
  snapshot.formFingerprint = greenhouseFormFingerprint(snapshot);
  const payload: ProviderCapturePayload = { version: 1, candidateId, runId, jobKey,
    leadId, leaseToken, consentVersion: 1, postUrl,
    formFingerprint: snapshot.formFingerprint,
    capturedAtEpoch: now - 5, expiresAtEpoch: now + 300,
    snapshot, hiddenValues: [{ name: "authenticity_token", value: "owner-captured" }],
    files: includePdf ? [{ name: "resume", filename: "resume.pdf",
      contentType: "application/pdf" }] : [], attestedBy: "owner-1" };
  const signed = () => ({ payload, signatureBase64: sign(null,
    canonicalProviderCapture(payload), privateKey).toString("base64") });
  const ports: ProviderMaterialWriterPorts = {
    loadPreIntentMaterialRun: vi.fn(async () => run),
    captureSignedProviderInputs: vi.fn(async () => signed()),
    renderVerifiedJobPdf: vi.fn(async () => {
      const bytes = Buffer.from(pdf);
      rendererBytes.push(bytes);
      return { candidateId, runId, jobKey, leadId,
        profileArtifactId, filename: "resume.pdf", sha256: pdfSha256, bytes };
    }),
    putProviderInputs: vi.fn(async () => {}),
    putVerifiedJobPdf: vi.fn(async () => {}),
    reserveProviderAttempt: vi.fn(async () => {}),
    commitProviderMaterials: vi.fn(async () => {}),
  };
  return { payload, ports, rendererBytes };
}

describe("trusted provider materials", () => {
  it("binds signed hidden fields and one verified job PDF to a create-only attestation", async () => {
    const { ports, rendererBytes } = fixture();
    const issued = await issueProviderMaterialAttestation(candidateId, runId,
      trusted, ports, now);
    expect(issued.hiddenValues).toEqual([{ name: "authenticity_token", value: "owner-captured" }]);
    expect(issued.files).toEqual([expect.objectContaining({ name: "resume",
      sha256: pdfSha256, sizeBytes: pdf.byteLength })]);
    expect(ports.putVerifiedJobPdf).toHaveBeenCalledWith(candidateId, runId,
      issued.files[0]!.artifactId, expect.any(Uint8Array), issued.attestationId);
    expect(ports.reserveProviderAttempt).toHaveBeenCalledWith(issued, expect.any(String));
    expect(ports.commitProviderMaterials).toHaveBeenCalledWith(issued,
      expect.any(String), expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(rendererBytes[0]?.every(value => value === 0)).toBe(true);
  });

  it("fails closed when no trusted job PDF source is configured", async () => {
    const { ports } = fixture();
    delete ports.renderVerifiedJobPdf;
    await expect(issueProviderMaterialAttestation(candidateId, runId,
      trusted, ports, now)).rejects.toThrow("Trusted job PDF source unavailable");
    expect(ports.putProviderInputs).not.toHaveBeenCalled();
  });

  it("does not write ciphertext if the durable attempt cannot be reserved", async () => {
    const { ports } = fixture();
    ports.reserveProviderAttempt = vi.fn(async () => { throw new Error("attempt unavailable"); });
    await expect(issueProviderMaterialAttestation(candidateId, runId,
      trusted, ports, now)).rejects.toThrow("attempt unavailable");
    expect(ports.putProviderInputs).not.toHaveBeenCalled();
    expect(ports.putVerifiedJobPdf).not.toHaveBeenCalled();
    expect(ports.commitProviderMaterials).not.toHaveBeenCalled();
  });

  it("rejects a signature changed after owner capture", async () => {
    const { payload, ports } = fixture();
    const original = await ports.captureSignedProviderInputs(run);
    payload.hiddenValues[0]!.value = "browser-injected";
    ports.captureSignedProviderInputs = vi.fn(async () => ({
      payload, signatureBase64: original.signatureBase64 }));
    await expect(issueProviderMaterialAttestation(candidateId, runId,
      trusted, ports, now)).rejects.toThrow("signature invalid");
    expect(ports.putProviderInputs).not.toHaveBeenCalled();
  });

  it("rejects a stale lease and a PDF for another approved profile", async () => {
    const { payload, ports } = fixture();
    payload.leaseToken = "00000000-0000-4000-8000-000000000007";
    await expect(issueProviderMaterialAttestation(candidateId, runId,
      trusted, ports, now)).rejects.toThrow("does not match current form");
    const second = fixture();
    const wrongBytes = Buffer.from(pdf);
    second.ports.renderVerifiedJobPdf = vi.fn(async () => ({ candidateId, runId,
      jobKey, leadId, profileArtifactId: "00000000-0000-4000-8000-000000000008",
      filename: "resume.pdf", sha256: pdfSha256, bytes: wrongBytes }));
    await expect(issueProviderMaterialAttestation(candidateId, runId,
      trusted, second.ports, now)).rejects.toThrow("verification failed");
    expect(wrongBytes.every(value => value === 0)).toBe(true);
    expect(second.ports.commitProviderMaterials).not.toHaveBeenCalled();
  });

  it("rejects browser-added hidden names", async () => {
    const { payload, ports } = fixture(false);
    payload.hiddenValues.push({ name: "extra", value: "bad" });
    await expect(issueProviderMaterialAttestation(candidateId, runId,
      trusted, ports, now)).rejects.toThrow("does not match current form");
  });

  it("uploads the validated copy when the PDF source buffer changes after verification", async () => {
    const { ports } = fixture();
    const mutableSource = Buffer.from(pdf);
    ports.renderVerifiedJobPdf = vi.fn(async () => ({ candidateId, runId,
      jobKey, leadId, profileArtifactId, filename: "resume.pdf",
      sha256: pdfSha256, bytes: mutableSource }));
    ports.putProviderInputs = vi.fn(async () => { mutableSource.fill(0); });
    let uploadedDigest = "";
    ports.putVerifiedJobPdf = vi.fn(async (_candidate, _run, _artifact, bytes) => {
      uploadedDigest = createHash("sha256").update(bytes).digest("hex");
    });
    await issueProviderMaterialAttestation(candidateId, runId, trusted, ports, now);
    expect(uploadedDigest).toBe(pdfSha256);
    expect(mutableSource.every(byte => byte === 0)).toBe(true);
  });

  it("clears the renderer's plaintext PDF even when its binding is rejected", async () => {
    const { ports } = fixture();
    const source = Buffer.from(pdf);
    ports.renderVerifiedJobPdf = vi.fn(async () => ({ candidateId, runId,
      jobKey, leadId, profileArtifactId: "00000000-0000-4000-8000-000000000008",
      filename: "resume.pdf", sha256: pdfSha256, bytes: source }));
    await expect(issueProviderMaterialAttestation(candidateId, runId,
      trusted, ports, now)).rejects.toThrow("verification failed");
    expect(source.every(byte => byte === 0)).toBe(true);
  });

  it("clears both PDF buffers if capture serialization fails before the upload", async () => {
    const { ports } = fixture();
    const source = Buffer.from(pdf);
    const capture = ports.captureSignedProviderInputs;
    let signed: Awaited<ReturnType<typeof capture>> | undefined;
    ports.captureSignedProviderInputs = vi.fn(async current => {
      signed = await capture(current);
      return signed;
    });
    ports.renderVerifiedJobPdf = vi.fn(async () => {
      // This mutation happens after signature verification, during rendering.
      (signed as unknown as Record<string, unknown>).cycle = signed;
      return { candidateId, runId, jobKey, leadId, profileArtifactId,
        filename: "resume.pdf", sha256: pdfSha256, bytes: source };
    });
    const from = vi.spyOn(Buffer, "from");
    let copy: Buffer | undefined;
    try {
      await expect(issueProviderMaterialAttestation(candidateId, runId,
        trusted, ports, now)).rejects.toThrow("circular");
      const index = from.mock.calls.findIndex(args => args[0] === source);
      copy = from.mock.results[index]?.value as Buffer | undefined;
    } finally {
      from.mockRestore();
    }
    expect(ports.putProviderInputs).not.toHaveBeenCalled();
    expect(source.every(byte => byte === 0)).toBe(true);
    expect(copy).toBeDefined();
    expect(copy!.every(byte => byte === 0)).toBe(true);
  });

  it("clears both PDF buffers if renderer metadata throws during validation", async () => {
    const { ports } = fixture();
    const source = Buffer.from(pdf);
    ports.renderVerifiedJobPdf = vi.fn(async () => ({ candidateId, runId,
      jobKey, leadId, profileArtifactId, filename: "resume.pdf", bytes: source,
      get sha256(): string { throw new Error("renderer metadata unavailable"); } }));
    const from = vi.spyOn(Buffer, "from");
    let copy: Buffer | undefined;
    try {
      await expect(issueProviderMaterialAttestation(candidateId, runId,
        trusted, ports, now)).rejects.toThrow("renderer metadata unavailable");
      const index = from.mock.calls.findIndex(args => args[0] === source);
      copy = from.mock.results[index]?.value as Buffer | undefined;
    } finally {
      from.mockRestore();
    }
    expect(source.every(byte => byte === 0)).toBe(true);
    expect(copy).toBeDefined();
    expect(copy!.every(byte => byte === 0)).toBe(true);
  });

  it("reads renderer-owned PDF bytes once and clears that exact source", async () => {
    const { ports } = fixture();
    const source = Buffer.from(pdf);
    let reads = 0;
    ports.renderVerifiedJobPdf = vi.fn(async () => ({ candidateId, runId,
      jobKey, leadId, profileArtifactId, filename: "resume.pdf", sha256: pdfSha256,
      get bytes(): Uint8Array {
        if (++reads > 1) throw new Error("source bytes read twice");
        return source;
      } }));
    await issueProviderMaterialAttestation(candidateId, runId, trusted, ports, now);
    expect(reads).toBe(1);
    expect(source.every(byte => byte === 0)).toBe(true);
  });

  it("clears the private capture buffer after the create-only write", async () => {
    const { ports } = fixture();
    let retained: Uint8Array | undefined;
    ports.putProviderInputs = vi.fn(async (_candidate, _run, _artifact, bytes) => {
      retained = bytes;
      expect(Buffer.from(bytes).toString("utf8")).toContain("owner-captured");
    });
    await issueProviderMaterialAttestation(candidateId, runId, trusted, ports, now);
    expect(retained).toBeDefined();
    expect(Buffer.from(retained!).every(byte => byte === 0)).toBe(true);
  });
});

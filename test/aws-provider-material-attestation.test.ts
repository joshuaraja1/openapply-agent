import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { greenhouseFormFingerprint } from "../src/browser/greenhouse-question-snapshot.js";
import { DynamoFactBackedManifestLedger } from "../src/cloud/aws-fact-backed-manifest-ledger.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { canonicalProviderCapture,
  type ProviderCapturePayload } from "../src/cloud/provider-material-attestation.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leadId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const profileArtifactId = "00000000-0000-4000-8000-000000000005";
const receiptArtifactId = "00000000-0000-4000-8000-000000000006";
const attestationId = "00000000-0000-4000-8000-000000000007";
const captureArtifactId = "00000000-0000-4000-8000-000000000008";
const fileArtifactId = "00000000-0000-4000-8000-000000000009";
const job = { provider: "greenhouse" as const, employerId: "example", requisitionId: "12345" };
const jobKey = officialJobKey(job);
const postUrl = "https://boards.greenhouse.io/example/jobs/12345/apply";
const now = 1_800_000_000;
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 42)]);
const pdfSha256 = createHash("sha256").update(pdf).digest("hex");
const run = { candidateId, runId, subjectId: "user-1", profileArtifactId,
  leaseToken, consentVersion: 1, leadId, receiptArtifactId, job, postUrl };

function fixture() {
  const snapshot = { jobKey, postUrl,
    embedUrl: "https://job-boards.greenhouse.io/embed/job_app?for=example&token=12345",
    hiddenNames: ["authenticity_token"],
    questions: [{ name: "resume", kind: "file" as const, multiple: false,
      accept: "application/pdf" }], formFingerprint: "" };
  snapshot.formFingerprint = greenhouseFormFingerprint(snapshot as never);
  const payload: ProviderCapturePayload = { version: 1, candidateId, runId,
    jobKey, leadId, leaseToken, consentVersion: 1, postUrl,
    formFingerprint: snapshot.formFingerprint, capturedAtEpoch: now - 5,
    expiresAtEpoch: now + 300, snapshot,
    hiddenValues: [{ name: "authenticity_token", value: "owner-secret" }],
    files: [{ name: "resume", filename: "resume.pdf",
      contentType: "application/pdf" }], attestedBy: "owner-1" };
  const signed = { payload, signatureBase64: sign(null,
    canonicalProviderCapture(payload), privateKey).toString("base64") };
  const record = { attestationId, candidateId, runId, jobKey, leadId,
    leaseToken, consentVersion: 1, postUrl,
    formFingerprint: snapshot.formFingerprint,
    capturedAtEpoch: payload.capturedAtEpoch,
    expiresAtEpoch: payload.expiresAtEpoch,
    hiddenValues: payload.hiddenValues,
    files: [{ name: "resume", filename: "resume.pdf",
      contentType: "application/pdf" as const, artifactId: fileArtifactId,
      sha256: pdfSha256, sizeBytes: pdf.byteLength }] };
  const materialsSha256 = createHash("sha256").update(JSON.stringify({
    providerTokens: record.hiddenValues,
    files: record.files.map(({ name, filename, contentType, sha256 }) =>
      ({ name, filename, contentType, sha256 })) })).digest("hex");
  const rows = new Map([
    [`PROVIDER_INPUTS_CURRENT#${runId}`, { attestationId,
      formFingerprint: snapshot.formFingerprint }],
    [`PROVIDER_INPUTS#${runId}#${attestationId}`,
      { candidateId, runId, jobKey, leadId, leaseToken,
        consentVersion: 1, postUrl, formFingerprint: snapshot.formFingerprint,
        capturedAtEpoch: payload.capturedAtEpoch,
        expiresAtEpoch: payload.expiresAtEpoch, materialsSha256,
        captureArtifactId, fileArtifactId, state: "attested" }],
  ]);
  const send = vi.fn(async (command: GetCommand) => ({
    Item: rows.get(String(command.input.Key?.sk)) }));
  const vault = { readProviderInputs: vi.fn(async () =>
    Buffer.from(JSON.stringify({ record, signed }))),
    readVerifiedJobPdf: vi.fn(async () => Buffer.from(pdf)) };
  const ledger = new DynamoFactBackedManifestLedger({ send } as never,
    "openapply-staging-run-ledger", "openapply-staging-entitlements",
    vault as never, new Map([["reviewer-1", pem]]), () => now,
    new Map([["owner-1", pem]]));
  vi.spyOn(ledger, "loadCurrentRun").mockResolvedValue(run);
  return { ledger, rows, vault, record };
}

describe("provider material ledger reader", () => {
  it("strongly reads a signed capture and immutable PDF by digest", async () => {
    const { ledger, record, vault } = fixture();
    expect(await ledger.loadVerifiedProviderMaterials(candidateId, runId,
      record.formFingerprint)).toEqual(record);
    expect(vault.readVerifiedJobPdf).toHaveBeenCalledWith(candidateId, runId,
      fileArtifactId, pdfSha256);
  });

  it("rejects a changed durable digest, missing pointer, and changed PDF length", async () => {
    const changed = fixture();
    changed.rows.get(`PROVIDER_INPUTS#${runId}#${attestationId}`)!.materialsSha256 = "a".repeat(64);
    expect(await changed.ledger.loadVerifiedProviderMaterials(candidateId, runId,
      changed.record.formFingerprint)).toBeNull();
    const missing = fixture();
    missing.rows.delete(`PROVIDER_INPUTS_CURRENT#${runId}`);
    expect(await missing.ledger.loadVerifiedProviderMaterials(candidateId, runId,
      missing.record.formFingerprint)).toBeNull();
    const short = fixture();
    short.vault.readVerifiedJobPdf.mockResolvedValueOnce(Buffer.from("%PDF-short"));
    expect(await short.ledger.loadVerifiedProviderMaterials(candidateId, runId,
      short.record.formFingerprint)).toBeNull();
  });

  it("rejects a forged owner signature", async () => {
    const forged = fixture();
    const bytes = await forged.vault.readProviderInputs();
    const stored = JSON.parse(bytes.toString("utf8"));
    stored.signed.signatureBase64 = Buffer.alloc(64).toString("base64");
    forged.vault.readProviderInputs.mockResolvedValueOnce(Buffer.from(JSON.stringify(stored)));
    await expect(forged.ledger.loadVerifiedProviderMaterials(candidateId, runId,
      forged.record.formFingerprint)).rejects.toThrow("signature invalid");
  });
});

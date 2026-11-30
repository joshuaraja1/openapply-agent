import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { z } from "zod";
import { greenhouseFormFingerprint, type GreenhouseQuestionSnapshot } from "../browser/greenhouse-question-snapshot.js";
import { isExactGreenhouseEmbed } from "../browser/greenhouse-frame.js";
import { officialJobKey } from "./durable-journal.js";
import { exactClassicGreenhousePost } from "./reviewed-form-action.js";
import type { PreIntentMaterialRun, VerifiedProviderMaterials } from "./fact-backed-form-manifest.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_\[\].-]{0,127}$/);
const filename = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/);
const hidden = z.strictObject({ name, value: z.string().min(1).max(4096)
  .refine(value => !/[\u0000-\u001f\u007f]/.test(value)) });
const file = z.strictObject({ name, filename,
  contentType: z.literal("application/pdf") });
export const providerCapturePayloadSchema = z.strictObject({ version: z.literal(1),
  candidateId: uuid, runId: uuid, jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid, leaseToken: uuid, consentVersion: z.number().int().positive(),
  postUrl: z.url(), formFingerprint: hex,
  capturedAtEpoch: z.number().int().nonnegative(),
  expiresAtEpoch: z.number().int().positive(),
  snapshot: z.unknown(), hiddenValues: z.array(hidden).max(20),
  files: z.array(file).max(1), attestedBy: z.string().min(1) });

export type ProviderCapturePayload = z.infer<typeof providerCapturePayloadSchema>;
export interface SignedProviderCapture {
  payload: ProviderCapturePayload;
  signatureBase64: string;
}

/** The owner signs this canonical payload after its own browser capture. */
export function canonicalProviderCapture(payload: ProviderCapturePayload): Buffer {
  return Buffer.from(JSON.stringify(payload), "utf8");
}

export function verifySignedProviderCapture(value: unknown,
  trustedAttesters: ReadonlyMap<string, string>): SignedProviderCapture {
  const signed = z.strictObject({ payload: providerCapturePayloadSchema,
    signatureBase64: z.base64() }).parse(value);
  const keyPem = trustedAttesters.get(signed.payload.attestedBy);
  if (!keyPem) throw new Error("Trusted provider capture signature unavailable");
  const key = createPublicKey(keyPem);
  if (key.asymmetricKeyType !== "ed25519" || !verify(null,
    canonicalProviderCapture(signed.payload), key,
    Buffer.from(signed.signatureBase64, "base64"))) {
    throw new Error("Trusted provider capture signature invalid");
  }
  return signed;
}

export function assertProviderCaptureBinding(payload: ProviderCapturePayload,
  run: PreIntentMaterialRun, nowEpoch: number): void {
  const snapshot = payload.snapshot as GreenhouseQuestionSnapshot;
  if (!snapshot || typeof snapshot !== "object"
    || payload.candidateId !== run.candidateId || payload.runId !== run.runId
    || payload.jobKey !== officialJobKey(run.job) || payload.leadId !== run.leadId
    || payload.leaseToken !== run.leaseToken
    || payload.consentVersion !== run.consentVersion
    || payload.postUrl !== run.postUrl
    || payload.capturedAtEpoch > nowEpoch || payload.expiresAtEpoch <= nowEpoch
    || payload.expiresAtEpoch - payload.capturedAtEpoch > 600
    || snapshot.jobKey !== payload.jobKey || snapshot.postUrl !== payload.postUrl
    || !isExactGreenhouseEmbed(snapshot.embedUrl, {
      boardToken: run.job.employerId, requisitionId: run.job.requisitionId })
    || !Array.isArray(snapshot.hiddenNames) || !Array.isArray(snapshot.questions)
    || snapshot.hiddenNames.length > 20
    || snapshot.questions.length < 1 || snapshot.questions.length > 80
    || snapshot.hiddenNames.some(item => !name.safeParse(item).success)
    || new Set(snapshot.hiddenNames).size !== snapshot.hiddenNames.length
    || snapshot.questions.some(item => !name.safeParse(item?.name).success
      || snapshot.hiddenNames.includes(item.name))
    || new Set(snapshot.questions.map(item => item.name)).size !== snapshot.questions.length
    || snapshot.formFingerprint !== payload.formFingerprint
    || greenhouseFormFingerprint(snapshot) !== payload.formFingerprint
    || snapshot.hiddenNames.length !== payload.hiddenValues.length
    || payload.hiddenValues.some((item, index) => item.name !== snapshot.hiddenNames[index])
    || snapshot.questions.filter(question => question.kind === "file").length !== payload.files.length
    || payload.files.some(item => !snapshot.questions.some(question =>
      question.kind === "file" && question.name === item.name && !question.multiple
      && (!question.accept || question.accept.split(",").map(value => value.trim())
        .some(value => value === "application/pdf" || value === ".pdf"))))) {
    throw new Error("Signed provider capture does not match current form");
  }
}

export interface VerifiedJobPdfSource {
  candidateId: string; runId: string; jobKey: string; leadId: string;
  profileArtifactId: string; filename: string;
  /** Digest returned by the trusted résumé renderer and verifier. */
  /** Ownership transfers to the issuer, which clears these bytes immediately
   * after taking its validated private copy. */
  sha256: string; bytes: Uint8Array;
}

export interface ProviderMaterialWriterPorts {
  /** Trusted pre-intent reader; the manifest issuer uses loadCurrentRun. */
  loadPreIntentMaterialRun(candidateId: string, runId: string): Promise<PreIntentMaterialRun | null>;
  /** Private owner capture, never an HTTP request from the browser task. */
  captureSignedProviderInputs(run: PreIntentMaterialRun): Promise<SignedProviderCapture>;
  /** Must render and verify the exact job PDF from the approved run profile.
   * No implementation exists in the deployed browser preview; fail closed. */
  renderVerifiedJobPdf?(run: PreIntentMaterialRun): Promise<VerifiedJobPdfSource>;
  putProviderInputs(candidateId: string, runId: string, artifactId: string,
    bytes: Uint8Array, attestationId: string): Promise<void>;
  putVerifiedJobPdf(candidateId: string, runId: string, artifactId: string,
    bytes: Uint8Array, attestationId: string): Promise<void>;
  /** Durable attempt must exist before either create-only ciphertext write. */
  reserveProviderAttempt(record: VerifiedProviderMaterials,
    captureArtifactId: string): Promise<void>;
  /** Atomic create-only row with current run, consent, lease, action, permit,
   * exact lead, and absent JOB-row conditions. */
  commitProviderMaterials(record: VerifiedProviderMaterials,
    captureArtifactId: string, materialsSha256: string): Promise<void>;
}

/** No employer POST or browser-task entry point. This only creates private
 * owner materials for the manifest issuer to read later. */
export async function issueProviderMaterialAttestation(candidateId: string, runId: string,
  trustedAttesters: ReadonlyMap<string, string>, ports: ProviderMaterialWriterPorts,
  nowEpoch = Math.floor(Date.now() / 1000)): Promise<VerifiedProviderMaterials> {
  uuid.parse(candidateId); uuid.parse(runId);
  const run = await ports.loadPreIntentMaterialRun(candidateId, runId);
  if (!run || run.candidateId !== candidateId || run.runId !== runId
    || run.job.provider !== "greenhouse" || !uuid.safeParse(run.profileArtifactId).success
    || !uuid.safeParse(run.leaseToken).success || !uuid.safeParse(run.leadId).success
    || !exactClassicGreenhousePost(run.postUrl, run.job.employerId,
      run.job.requisitionId)) throw new Error("Current exact-job run unavailable");
  const signed = await ports.captureSignedProviderInputs(run);
  const payload = verifySignedProviderCapture(signed, trustedAttesters).payload;
  assertProviderCaptureBinding(payload, run, nowEpoch);
  const snapshot = payload.snapshot as GreenhouseQuestionSnapshot;
  const files: VerifiedProviderMaterials["files"] = [];
  let pdf: VerifiedJobPdfSource | undefined;
  let validatedPdf: Buffer | undefined;
  let pdfArtifactId: string | undefined;
  let captureBytes: Buffer | undefined;
  try {
    if (payload.files.length) {
      if (!ports.renderVerifiedJobPdf) throw new Error("Trusted job PDF source unavailable");
      pdf = await ports.renderVerifiedJobPdf(run);
      const sourceBytes = pdf.bytes;
      try {
        const bytes = Buffer.from(sourceBytes);
        // Register the copy before metadata checks so every exit clears it.
        validatedPdf = bytes;
        if (pdf.candidateId !== candidateId || pdf.runId !== runId
          || pdf.jobKey !== payload.jobKey || pdf.leadId !== run.leadId
          || pdf.profileArtifactId !== run.profileArtifactId
          || pdf.filename !== payload.files[0]!.filename
          || !filename.safeParse(pdf.filename).success || !hex.safeParse(pdf.sha256).success
          || bytes.byteLength < 100 || bytes.byteLength > 2 * 1024 * 1024
          || bytes.subarray(0, 5).toString("ascii") !== "%PDF-"
          || createHash("sha256").update(bytes).digest("hex") !== pdf.sha256) {
          throw new Error("Trusted job PDF verification failed");
        }
        pdfArtifactId = randomUUID();
        files.push({ ...payload.files[0]!, artifactId: pdfArtifactId,
          sha256: pdf.sha256, sizeBytes: bytes.byteLength });
      } finally {
        sourceBytes.fill(0);
      }
    }
    const record: VerifiedProviderMaterials = {
      attestationId: randomUUID(), candidateId, runId, jobKey: payload.jobKey,
      leadId: run.leadId, leaseToken: run.leaseToken,
      consentVersion: run.consentVersion, postUrl: run.postUrl,
      formFingerprint: payload.formFingerprint,
      capturedAtEpoch: payload.capturedAtEpoch,
      expiresAtEpoch: payload.expiresAtEpoch,
      hiddenValues: payload.hiddenValues, files,
    };
    const materialsSha256 = createHash("sha256").update(JSON.stringify({
      providerTokens: record.hiddenValues,
      files: record.files.map(({ name, filename, contentType, sha256 }) =>
        ({ name, filename, contentType, sha256 })) })).digest("hex");
    const captureArtifactId = randomUUID();
    captureBytes = Buffer.from(JSON.stringify({ record, signed }));
    await ports.reserveProviderAttempt(record, captureArtifactId);
    await ports.putProviderInputs(candidateId, runId, captureArtifactId, captureBytes,
      record.attestationId);
    if (validatedPdf && pdfArtifactId) {
      await ports.putVerifiedJobPdf(candidateId, runId, pdfArtifactId, validatedPdf,
        record.attestationId);
    }
    await ports.commitProviderMaterials(record, captureArtifactId, materialsSha256);
    return record;
  } finally {
    validatedPdf?.fill(0);
    captureBytes?.fill(0);
  }
}

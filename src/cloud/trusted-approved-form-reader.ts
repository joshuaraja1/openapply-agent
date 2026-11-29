import { createHash } from "node:crypto";
import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { CandidateVault } from "./candidate-vault.js";
import { officialJobKey } from "./durable-journal.js";
import type { ApprovedEmployerFormManifest } from "./approved-employer-form.js";
import type { TrustedPostBinding } from "./trusted-employer-post.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const fieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_\[\].-]{0,127}$/);
const filename = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/);
const textField = z.strictObject({ name: fieldName, value: z.string().max(16_384) });
const providerField = z.strictObject({ name: fieldName, value: z.string().min(1).max(4_096)
  .refine(value => !/[\u0000-\u001f\u007f]/.test(value)) });
const file = z.strictObject({ name: fieldName, filename,
  contentType: z.literal("application/pdf"), sha256: hex });
const manifestSchema = z.strictObject({ candidateId: uuid, runId: uuid,
  leaseToken: uuid, jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid, consentVersion: z.number().int().positive(), postUrl: z.url(),
  answers: z.array(textField).min(1).max(100),
  providerTokens: z.array(providerField).max(20), files: z.array(file).max(1) });
const recordSchema = z.object({ pk: z.string(), sk: z.string(),
  version: z.literal(1), artifactId: uuid, sha256: hex,
  candidateId: uuid, runId: uuid, subjectId: z.string().min(1).max(128),
  jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/), leadId: uuid,
  receiptArtifactId: uuid, leaseToken: uuid, consentVersion: z.number().int().positive(),
  postUrl: z.url(), providerMaterials: z.object({ attestationId: uuid, sha256: hex,
    fileArtifactId: uuid.optional(), capturedAtEpoch: z.number().int().nonnegative(),
    expiresAtEpoch: z.number().int().positive() }).optional() });

/** Reads only a committed, exact-run encrypted manifest. The create-only
 * manifest row is checked twice; the later one-send transaction must still
 * fence consent, deletion, lease, paid access, and the submit intent. */
export class DynamoTrustedApprovedFormReader {
  constructor(private readonly db: Pick<DynamoDBDocumentClient, "send">,
    private readonly ledgerTable: string,
    private readonly vault: Pick<CandidateVault, "readApprovedFormVerified">,
    private readonly clock: () => number = Date.now) {
    if (!ledgerTable.trim()) throw new Error("Trusted manifest table is unavailable");
  }

  async loadApprovedFormManifest(binding: TrustedPostBinding): Promise<ApprovedEmployerFormManifest | null> {
    const candidateId = uuid.parse(binding.candidateId);
    const runId = uuid.parse(binding.runId);
    const leaseToken = uuid.parse(binding.leaseToken);
    const leadId = uuid.parse(binding.leadId);
    const receiptArtifactId = uuid.parse(binding.receiptArtifactId);
    const pk = `CANDIDATE#${candidateId}`;
    const sk = `APPROVED_FORM_MANIFEST#${runId}`;
    const read = async () => recordSchema.safeParse((await this.db.send(new GetCommand({
      TableName: this.ledgerTable, Key: { pk, sk }, ConsistentRead: true,
    }))).Item);
    const first = await read();
    if (!first.success) return null;
    const record = first.data;
    if (record.pk !== pk || record.sk !== sk || record.candidateId !== candidateId
      || record.runId !== runId || record.subjectId !== binding.subjectId
      || record.leaseToken !== leaseToken || record.leadId !== leadId
      || record.jobKey !== officialJobKey(binding.job)
      || record.receiptArtifactId !== receiptArtifactId
      || record.artifactId !== binding.approvedFormArtifactId
      || record.sha256 !== binding.approvedFormSha256
      || record.consentVersion !== binding.consentVersion
      || record.postUrl !== binding.postUrl) return null;
    const now = Math.floor(this.clock() / 1000);
    if (!Number.isSafeInteger(now) || now < 0) return null;
    const materials = record.providerMaterials;
    if (materials && (materials.capturedAtEpoch > now || materials.expiresAtEpoch <= now
      || materials.expiresAtEpoch - materials.capturedAtEpoch > 600)) return null;

    const plaintext = await this.vault.readApprovedFormVerified(candidateId, runId,
      record.artifactId, record.sha256);
    try {
      let json: unknown;
      try { json = JSON.parse(plaintext.toString("utf8")); }
      catch { return null; }
      const parsed = manifestSchema.safeParse(json);
      if (!parsed.success) return null;
      const manifest = parsed.data;
      if (manifest.candidateId !== candidateId || manifest.runId !== runId
        || manifest.leaseToken !== leaseToken || manifest.leadId !== leadId
        || manifest.jobKey !== record.jobKey || manifest.postUrl !== record.postUrl
        || manifest.consentVersion !== record.consentVersion
        || manifest.answers.length + manifest.providerTokens.length + manifest.files.length > 100
        || new Set([...manifest.answers, ...manifest.providerTokens, ...manifest.files]
          .map(item => item.name)).size !== manifest.answers.length
          + manifest.providerTokens.length + manifest.files.length) return null;
      if (materials) {
        const afterRead = Math.floor(this.clock() / 1000);
        if (!Number.isSafeInteger(afterRead) || materials.expiresAtEpoch <= afterRead) return null;
        const digest = createHash("sha256").update(JSON.stringify({
          providerTokens: manifest.providerTokens, files: manifest.files })).digest("hex");
        if (digest !== materials.sha256
          || Boolean(materials.fileArtifactId) !== (manifest.files.length === 1)) return null;
      } else if (manifest.providerTokens.length || manifest.files.length) return null;
      const second = await read();
      if (!second.success || JSON.stringify(second.data) !== JSON.stringify(record)) return null;
      return manifest;
    } finally {
      plaintext.fill(0);
    }
  }
}

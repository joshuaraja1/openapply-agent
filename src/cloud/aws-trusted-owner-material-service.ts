import { createPrivateKey, createPublicKey } from "node:crypto";
import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { isAbsolute } from "node:path";
import { captureTrustedGreenhouseOwner } from "../browser/trusted-greenhouse-owner-capture.js";
import { CandidateVault } from "./candidate-vault.js";
import { DynamoFactBackedManifestLedger } from "./aws-fact-backed-manifest-ledger.js";
import type { createBrokeredOwnerMaterialDataPorts }
  from "./signed-owner-material-broker-client.js";
import { boundJob } from "./hosted-pre-submit-preview.js";
import { issueProviderMaterialAttestation, type ProviderMaterialWriterPorts,
  type ProviderCapturePayload, type SignedProviderCapture,
  type VerifiedJobPdfSource } from "./provider-material-attestation.js";
import { renderTrustedJobPdf } from "./trusted-job-pdf-source.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";
import { validatePrivateGreenhouseReadConfig,
  type PrivateGreenhouseReadConfig } from "./signed-private-greenhouse-read-client.js";
import type { PreIntentMaterialRun, VerifiedProviderMaterials } from "./fact-backed-form-manifest.js";
import type { OfficialLeadRow } from "./official-lead-sync.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const ownerId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export interface AwsTrustedOwnerMaterialConfig {
  /** Immutable one-run launcher scope. A successor lease must use a new task. */
  expectedScope: { candidateId: string; runId: string; leaseToken: string };
  region: string;
  ledgerTable: string;
  entitlementTable: string;
  artifactBucket: string;
  kmsKeyArn: string;
  privateRoot: string;
  tectonicBinary: string;
  tectonicCache: string;
  attestedBy: string;
  /** Production signs one exact payload through an IAM-bound private broker. */
  signCapture?: (payload: ProviderCapturePayload) => Promise<string>;
  brokeredData?: ReturnType<typeof createBrokeredOwnerMaterialDataPorts>;
  /** Local fixture only. Never pass a reusable key to a production task. */
  ownerPrivateKeyPem?: string;
  reviewerPublicKeys: ReadonlyMap<string, string>;
  ownerPublicKeys: ReadonlyMap<string, string>;
  /** Exact private API endpoint for the separately isolated owner task. Omit to
   * leave real owner capture disabled. Never accept this from a browser run. */
  privateRead?: PrivateGreenhouseReadConfig;
  /** Distinct private API used only for brokered material signing and data operations. */
  privateBroker?: PrivateGreenhouseReadConfig;
}

export interface TrustedOwnerMaterialTestPorts {
  db: Pick<DynamoDBDocumentClient, "send">;
  vault: Pick<CandidateVault, "read" | "putProviderInputs" | "putVerifiedJobPdf">;
  ledger: Pick<DynamoFactBackedManifestLedger,
    "loadPreIntentMaterialRun" | "reserveProviderAttempt" | "commitProviderMaterials">;
  capture?(run: PreIntentMaterialRun, postingUrl: string): Promise<SignedProviderCapture>;
  renderPdf(run: PreIntentMaterialRun): Promise<VerifiedJobPdfSource>;
}

/** Isolated owner composition. Production storage calls cross the signed
 * private broker; the broker owns conditional ledger writes and KMS/S3 vault
 * operations. This task has no direct shared data-store grant. */
export function createAwsTrustedOwnerMaterialService(config: AwsTrustedOwnerMaterialConfig,
  testOnly?: TrustedOwnerMaterialTestPorts): {
    issue(candidateId: string, runId: string): Promise<VerifiedProviderMaterials>;
  } {
  const trusted = { ...config,
    expectedScope: Object.freeze({ ...config.expectedScope }),
    privateRead: config.privateRead && Object.freeze({ ...config.privateRead }),
    reviewerPublicKeys: new Map(config.reviewerPublicKeys),
    ownerPublicKeys: new Map(config.ownerPublicKeys) };
  if (testOnly && process.env.NODE_ENV !== "test") {
    throw new Error("Trusted owner fixture ports are unavailable outside tests");
  }
  ownerId.parse(trusted.attestedBy);
  uuid.parse(trusted.expectedScope.candidateId);
  uuid.parse(trusted.expectedScope.runId);
  uuid.parse(trusted.expectedScope.leaseToken);
  if (trusted.ledgerTable !== "openapply-staging-run-ledger"
    || !trusted.entitlementTable || trusted.entitlementTable === trusted.ledgerTable
    || !trusted.region || !trusted.artifactBucket || !trusted.kmsKeyArn
    || !isAbsolute(trusted.privateRoot) || !isAbsolute(trusted.tectonicBinary)
    || !isAbsolute(trusted.tectonicCache)) {
    throw new Error("Trusted owner material configuration is unavailable");
  }
  if (!trusted.privateRead && !testOnly?.capture) {
    throw new Error("Private Greenhouse owner read binding is unavailable");
  }
  if (trusted.privateRead) validatePrivateGreenhouseReadConfig(trusted.privateRead);
  const expectedPublic = trusted.ownerPublicKeys.get(trusted.attestedBy);
  if (!expectedPublic || !trusted.signCapture && !trusted.ownerPrivateKeyPem
    || trusted.ownerPrivateKeyPem && process.env.NODE_ENV !== "test") {
    throw new Error("Dedicated owner signing identity is unavailable");
  }
  if (trusted.ownerPrivateKeyPem) {
    const privateKey = createPrivateKey(trusted.ownerPrivateKeyPem);
    if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519"
      || createPublicKey(privateKey).export({ type: "spki", format: "der" })
        .toString("base64") !== createPublicKey(expectedPublic)
          .export({ type: "spki", format: "der" }).toString("base64"))
      throw new Error("Dedicated owner signing identity is unavailable");
  }
  if (!testOnly && !trusted.brokeredData)
    throw new Error("Private owner material data broker is unavailable");
  const db = testOnly?.db;
  const vault = testOnly?.vault;
  const ledger = testOnly?.ledger ?? trusted.brokeredData;
  if (!ledger) throw new Error("Owner material ledger unavailable");
  const loadScopedRun = async (candidateId: string, runId: string) => {
    if (candidateId !== trusted.expectedScope.candidateId
      || runId !== trusted.expectedScope.runId) return null;
    const run = await ledger.loadPreIntentMaterialRun(candidateId, runId);
    return run?.leaseToken === trusted.expectedScope.leaseToken ? run : null;
  };
  const loadOfficialLead = async (leadIdInput: string): Promise<OfficialLeadRow | null> => {
    const leadId = uuid.parse(leadIdInput);
    if (trusted.brokeredData) return trusted.brokeredData.loadOfficialLead(leadId);
    if (!db) throw new Error("Official lead reader unavailable");
    const result = await db.send(new GetCommand({ TableName: trusted.ledgerTable,
      Key: { pk: `LEAD#${leadId}`, sk: "VERIFIED" }, ConsistentRead: true }));
    const row = result.Item;
    if (!row || row.pk !== `LEAD#${leadId}` || row.sk !== "VERIFIED"
      || row.leadId !== leadId || row.status !== "open"
      || row.embeddedApplicationUrl !== undefined) return null;
    return row as unknown as OfficialLeadRow;
  };
  const capture = testOnly?.capture ?? (async (run: PreIntentMaterialRun, postingUrl: string) =>
    captureTrustedGreenhouseOwner({ privateRoot: trusted.privateRoot, run, postingUrl,
      attestedBy: trusted.attestedBy,
      ...(trusted.signCapture ? { signCapture: trusted.signCapture } : {}),
      ...(trusted.ownerPrivateKeyPem ? { ownerPrivateKeyPem: trusted.ownerPrivateKeyPem } : {}),
      pdfFilename: "resume.pdf", privateRead: { config: trusted.privateRead!,
        scope: { candidateId: run.candidateId, runId: run.runId,
          leaseToken: run.leaseToken } } }));
  const renderPdf = testOnly?.renderPdf ?? (async (run: PreIntentMaterialRun) =>
    renderTrustedJobPdf(run, { loadCurrentRun: loadScopedRun, loadOfficialLead,
    readApprovedProfile: (candidateId, artifactId) => trusted.brokeredData
      ? trusted.brokeredData.readApprovedProfile(candidateId, artifactId)
      : vault!.read(candidateId, artifactId),
    }, { privateRoot: trusted.privateRoot, tectonicBinary: trusted.tectonicBinary,
      tectonicCache: trusted.tectonicCache }));
  const ports: ProviderMaterialWriterPorts = {
    loadPreIntentMaterialRun: loadScopedRun,
    async captureSignedProviderInputs(run) {
      const lead = await loadOfficialLead(run.leadId);
      if (!lead) throw new Error("Exact current Greenhouse lead unavailable");
      boundJob(lead, run.job, new Date());
      const leadFingerprint = officialLeadReviewFingerprint(lead);
      const signed = await capture(run, lead.canonicalUrl);
      const after = await loadOfficialLead(run.leadId);
      if (!after || after.canonicalUrl !== lead.canonicalUrl
        || officialLeadReviewFingerprint(after) !== leadFingerprint) {
        throw new Error("Greenhouse lead changed during owner capture");
      }
      boundJob(after, run.job, new Date());
      return signed;
    },
    renderVerifiedJobPdf: renderPdf,
    putProviderInputs: (candidateId, runId, artifactId, bytes, attestationId) =>
      trusted.brokeredData
        ? trusted.brokeredData.putProviderInputs(candidateId, runId, artifactId, bytes, attestationId)
        : vault!.putProviderInputs(candidateId, runId, artifactId, bytes),
    putVerifiedJobPdf: (candidateId, runId, artifactId, bytes, attestationId) =>
      trusted.brokeredData
        ? trusted.brokeredData.putVerifiedJobPdf(candidateId, runId, artifactId, bytes, attestationId)
        : vault!.putVerifiedJobPdf(candidateId, runId, artifactId, bytes),
    reserveProviderAttempt: (record, artifactId) =>
      ledger.reserveProviderAttempt(record, artifactId),
    commitProviderMaterials: (record, artifactId, digest) =>
      ledger.commitProviderMaterials(record, artifactId, digest),
  };
  return { issue: async (candidateId: string, runId: string) => {
    if (candidateId !== trusted.expectedScope.candidateId
      || runId !== trusted.expectedScope.runId)
      throw new Error("Owner material run scope changed");
    return issueProviderMaterialAttestation(candidateId, runId,
      trusted.ownerPublicKeys, ports);
  } };
}

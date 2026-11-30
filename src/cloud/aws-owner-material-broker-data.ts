/** High-level tenant-bound material operations. The owner task never receives
 * shared DynamoDB, S3, or KMS credentials. */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { createHash } from "node:crypto";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { CandidateVault } from "./candidate-vault.js";
import { KmsDataKeys, S3ArtifactStore } from "./aws-artifact-store.js";
import { DynamoFactBackedManifestLedger } from "./aws-fact-backed-manifest-ledger.js";
import { providerAttemptKey } from "./provider-material-attempt.js";
import { officialJobKey } from "./durable-journal.js";
import { officialLeadReviewFingerprint } from "./real-submission-permit.js";
import { handleOwnerMaterialBrokerOperation,
  type OwnerMaterialBrokerEvent, type OwnerMaterialBrokerResponse }
  from "./owner-material-broker-http.js";
import { loadCurrentOwnerMaterialBinding,
  type OwnerMaterialBrokerReadConfig } from "./aws-owner-material-broker-read.js";
import type { VerifiedProviderMaterials } from "./fact-backed-form-manifest.js";
import type { OfficialLeadRow } from "./official-lead-sync.js";

export interface OwnerMaterialBrokerDataPorts {
  db: Pick<DynamoDBDocumentClient, "send">;
  vault: Pick<CandidateVault, "read" | "putProviderInputs" | "putVerifiedJobPdf"
    | "readProviderInputs" | "readVerifiedJobPdf">;
  ledger: Pick<DynamoFactBackedManifestLedger,
    "loadPreIntentMaterialRun" | "reserveProviderAttempt" | "commitProviderMaterials">;
  hasActivePaidAccess(subjectId: string, nowEpoch: number): Promise<boolean>;
  close?(): void;
}

function canonicalBytes(value: string, maxBytes: number): Buffer {
  const bytes = Buffer.from(value, "base64");
  if (!bytes.byteLength || bytes.byteLength > maxBytes
    || bytes.toString("base64") !== value) throw new Error("Material bytes unavailable");
  return bytes;
}

export async function handleAwsOwnerMaterialBrokerData(event: OwnerMaterialBrokerEvent,
  config: OwnerMaterialBrokerReadConfig, ports: OwnerMaterialBrokerDataPorts,
  nowEpoch = Math.floor(Date.now() / 1_000)): Promise<OwnerMaterialBrokerResponse> {
  return handleOwnerMaterialBrokerOperation(event, config, {
    loadCurrentBinding: (candidateId, runId, taskArn) =>
      loadCurrentOwnerMaterialBinding(config, ports.db, candidateId, runId,
        taskArn, nowEpoch, ports.hasActivePaidAccess),
    execute: async (operation, binding) => {
      switch (operation.kind) {
        case "load-run": {
          const run = await ports.ledger.loadPreIntentMaterialRun(operation.candidateId, operation.runId);
          if (!run || run.leaseToken !== operation.leaseToken) throw new Error("Run changed");
          return run;
        }
        case "read-lead": {
          const run = await ports.ledger.loadPreIntentMaterialRun(operation.candidateId, operation.runId);
          if (!run || run.leaseToken !== operation.leaseToken) throw new Error("Run changed");
          const lead = (await ports.db.send(new GetCommand({ TableName: config.ledgerTable,
            Key: { pk: `LEAD#${run.leadId}`, sk: "VERIFIED" },
            ConsistentRead: true }))).Item as OfficialLeadRow | undefined;
          if (!lead || lead.leadId !== run.leadId
            || lead.jobKey !== officialJobKey(run.job) || lead.status !== "open"
            || lead.expiresAt <= nowEpoch || lead.embeddedApplicationUrl !== undefined)
            throw new Error("Official lead changed");
          if (lead.canonicalUrl !== binding.reviewedPostingUrl
            || officialLeadReviewFingerprint(lead) !== binding.reviewedLeadFingerprint)
            throw new Error("Reviewed lead changed");
          return lead;
        }
        case "read-profile": {
          const bytes = await ports.vault.read(operation.candidateId, operation.artifactId);
          try {
            if (!bytes.byteLength || bytes.byteLength > 256 * 1024)
              throw new Error("Approved profile unavailable");
            return { encoding: "base64", bytes: bytes.toString("base64") };
          } finally { bytes.fill(0); }
        }
        case "mutation-status": {
          const key = providerAttemptKey(operation.candidateId, operation.runId,
            operation.attestationId);
          const attempt = (await ports.db.send(new GetCommand({ TableName: config.ledgerTable,
            Key: key, ConsistentRead: true }))).Item;
          const matching = attempt && ["pending", "committed"].includes(attempt.state)
            && attempt.candidateId === operation.candidateId
            && attempt.runId === operation.runId
            && attempt.leaseToken === operation.leaseToken
            && attempt.attestationId === operation.attestationId
            && attempt.captureArtifactId === operation.captureArtifactId
            && Number.isSafeInteger(attempt.expiresAtEpoch)
            && (attempt.state === "committed" || attempt.expiresAtEpoch > nowEpoch);
          if (!matching) return { applied: false };
          if ((operation.operationKind === "reserve-attempt"
            || operation.operationKind === "commit-materials")
            && attempt.recordSha256 !== operation.recordSha256)
            return { applied: false };
          if (operation.operationKind === "reserve-attempt") return { applied: true };
          if (operation.operationKind === "commit-materials") {
            if (attempt.state !== "committed") return { applied: false };
            const [current, row] = await Promise.all([
              ports.db.send(new GetCommand({ TableName: config.ledgerTable,
                Key: { pk: key.pk, sk: `PROVIDER_INPUTS_CURRENT#${operation.runId}` },
                ConsistentRead: true })),
              ports.db.send(new GetCommand({ TableName: config.ledgerTable,
                Key: { pk: key.pk,
                  sk: `PROVIDER_INPUTS#${operation.runId}#${operation.attestationId}` },
                ConsistentRead: true })),
            ]);
            return { applied: current.Item?.attestationId === operation.attestationId
              && row.Item?.state === "attested"
              && row.Item.candidateId === operation.candidateId
              && row.Item.runId === operation.runId
              && row.Item.leaseToken === operation.leaseToken
              && row.Item.attestationId === operation.attestationId
              && row.Item.captureArtifactId === operation.captureArtifactId
              && row.Item.materialsSha256 === operation.materialsSha256
              && row.Item.jobKey === binding.jobKey && row.Item.leadId === binding.leadId };
          }
          if (operation.operationKind === "create-provider-inputs"
            ? attempt.captureArtifactId !== operation.artifactId
            : attempt.fileArtifactId !== operation.artifactId) return { applied: false };
          let bytes: Buffer;
          try {
            bytes = operation.operationKind === "create-provider-inputs"
              ? await ports.vault.readProviderInputs(operation.candidateId,
                operation.runId, operation.artifactId!)
              : await ports.vault.readVerifiedJobPdf(operation.candidateId,
                operation.runId, operation.artifactId!, operation.contentSha256!);
          } catch { return { applied: false }; }
          try { return { applied: createHash("sha256").update(bytes).digest("hex")
            === operation.contentSha256 }; }
          finally { bytes.fill(0); }
        }
        case "reserve-attempt":
          await ports.ledger.reserveProviderAttempt(operation.record as unknown as VerifiedProviderMaterials,
            operation.captureArtifactId);
          return { reserved: true };
        case "commit-materials":
          if (!operation.materialsSha256) throw new Error("Material digest unavailable");
          await ports.ledger.commitProviderMaterials(operation.record as unknown as VerifiedProviderMaterials,
            operation.captureArtifactId, operation.materialsSha256);
          return { committed: true };
        case "create-provider-inputs":
        case "create-verified-pdf": {
          const key = providerAttemptKey(operation.candidateId, operation.runId,
            operation.attestationId!);
          const attempt = (await ports.db.send(new GetCommand({
            TableName: config.ledgerTable, Key: key, ConsistentRead: true }))).Item;
          if (attempt?.state !== "pending" || attempt.candidateId !== operation.candidateId
            || attempt.runId !== operation.runId || attempt.attestationId !== operation.attestationId
            || attempt.leaseToken !== operation.leaseToken
            || !Number.isSafeInteger(attempt.expiresAtEpoch)
            || attempt.expiresAtEpoch <= nowEpoch
            || (operation.kind === "create-provider-inputs"
              ? attempt.captureArtifactId !== operation.artifactId
              : attempt.fileArtifactId !== operation.artifactId))
            throw new Error("Provider attempt unavailable");
          const bytes = canonicalBytes(operation.bytesBase64!,
            operation.kind === "create-provider-inputs" ? 128 * 1024 : 2 * 1024 * 1024);
          try {
            if (operation.kind === "create-provider-inputs")
              await ports.vault.putProviderInputs(operation.candidateId,
                operation.runId, operation.artifactId, bytes);
            else await ports.vault.putVerifiedJobPdf(operation.candidateId,
              operation.runId, operation.artifactId, bytes);
            return { created: true };
          } finally { bytes.fill(0); }
        }
      }
    },
  }, nowEpoch);
}

/** AWS wiring remains inside the Lambda. The ledger supplies conditional
 * transactions; the vault supplies KMS context and create-only S3 writes. */
export function createAwsOwnerMaterialBrokerDataPorts(config: OwnerMaterialBrokerReadConfig,
  reviewerKeys: ReadonlyMap<string, string>, ownerKeys: ReadonlyMap<string, string>,
  hasActivePaidAccess: OwnerMaterialBrokerDataPorts["hasActivePaidAccess"]):
  OwnerMaterialBrokerDataPorts {
  const dynamo = new DynamoDBClient({ region: config.region });
  const db = DynamoDBDocumentClient.from(dynamo);
  const s3 = new S3Client({ region: config.region });
  const kms = new KMSClient({ region: config.region,
    endpoint: config.kmsEndpointUrl });
  const vault = new CandidateVault(new KmsDataKeys(kms, config.kmsKeyArn),
    new S3ArtifactStore(s3, config.artifactBucket));
  const ledger = new DynamoFactBackedManifestLedger(db, config.ledgerTable,
    config.entitlementTable, vault, reviewerKeys, undefined, ownerKeys);
  return { db, vault, ledger, hasActivePaidAccess,
    close: () => { dynamo.destroy(); s3.destroy(); kms.destroy(); } };
}

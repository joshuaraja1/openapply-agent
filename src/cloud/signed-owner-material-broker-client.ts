/** Private, signed data client for the one-run material task. No AWS data
 * credentials or generic SDK command crosses this boundary. */
import { Sha256 } from "@aws-crypto/sha256-js";
import { createHash } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentity, Provider } from "@smithy/types";
import { z } from "zod";
import { artifactObjectKey, providerInputsObjectKey,
  verifiedJobPdfObjectKey } from "./candidate-vault.js";
import { validatePrivateGreenhouseReadConfig,
  type PrivateGreenhouseReadConfig } from "./signed-private-greenhouse-read-client.js";
import type { PreIntentMaterialRun, VerifiedProviderMaterials }
  from "./fact-backed-form-manifest.js";
import type { OfficialLeadRow } from "./official-lead-sync.js";
import { providerMaterialRecordSha256 } from "./provider-material-operation-id.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/);

export interface OwnerMaterialBrokerScope {
  candidateId: string; runId: string; leaseToken: string; taskArn: string;
}

export async function invokeOwnerMaterialBroker(config: PrivateGreenhouseReadConfig,
  scope: OwnerMaterialBrokerScope, operation: Record<string, unknown>,
  ports: { credentials?: Provider<AwsCredentialIdentity>; fetcher?: typeof fetch } = {}):
  Promise<unknown> {
  validatePrivateGreenhouseReadConfig(config);
  const candidateId = uuid.parse(scope.candidateId);
  const runId = uuid.parse(scope.runId);
  const leaseToken = uuid.parse(scope.leaseToken);
  const observedTaskArn = taskArn.parse(scope.taskArn);
  const body = JSON.stringify({ ...operation, candidateId, runId,
    leaseToken, taskArn: observedTaskArn });
  if (Buffer.byteLength(body, "utf8") > 3_000_000)
    throw new Error("Owner material operation is oversized");
  const base = new URL(config.privateBaseUrl);
  const path = `/staging/owner-material/operation/${candidateId}/${runId}`;
  const signer = new SignatureV4({ service: "execute-api", region: config.region,
    credentials: ports.credentials ?? defaultProvider(), sha256: Sha256 });
  const signed = await signer.sign({ method: "POST", protocol: "https:",
    hostname: base.hostname, path, body, headers: { host: base.hostname,
      "content-type": "application/json" } });
  const target = new URL(path, base.origin);
  const response = await (ports.fetcher ?? fetch)(target, { method: "POST",
    headers: signed.headers, body, redirect: "manual", credentials: "omit",
    cache: "no-store", signal: AbortSignal.timeout(20_000) });
  if (response.status !== 200 || response.url !== target.href
    || response.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
    await response.body?.cancel().catch(() => {});
    throw new Error("Owner material broker operation was rejected");
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (!reader) throw new Error("Owner material broker response unavailable");
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 1_048_576) throw new Error("Owner material broker response is oversized");
      chunks.push(part.value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  const parsed = z.strictObject({ result: z.unknown() }).parse(JSON.parse(
    Buffer.concat(chunks, size).toString("utf8")));
  return parsed.result;
}

/** The caller supplies a newly checked run scope. Every call repeats its
 * immutable task ARN and lease; the broker independently re-reads both. */
export function createBrokeredOwnerMaterialDataPorts(config: PrivateGreenhouseReadConfig,
  scope: OwnerMaterialBrokerScope,
  invoke: typeof invokeOwnerMaterialBroker = invokeOwnerMaterialBroker) {
  const call = (operation: Record<string, unknown>) => invoke(config, scope, operation);
  let reservedCaptureArtifactId: string | undefined;
  const mutate = async (operation: Record<string, unknown>, status:
    Record<string, unknown>, successField: string): Promise<void> => {
    try {
      const result = await call(operation) as Record<string, unknown>;
      if (result?.[successField] !== true) throw new Error("Owner material mutation was rejected");
    } catch (error) {
      // A lost HTTP response never triggers another create-only write. Re-read
      // exact durable state with the same attestation operation ID instead.
      try {
        const state = await call({ kind: "mutation-status", ...status }) as
          { applied?: unknown };
        if (state?.applied === true) return;
      } catch { /* retain the original ambiguous failure */ }
      throw error;
    }
  };
  const exact = (candidateId: string, runId: string) => {
    if (candidateId !== scope.candidateId || runId !== scope.runId)
      throw new Error("Owner material run scope changed");
  };
  const context = (artifactId: string, purpose?: string) => ({ application: "openapply",
    version: "1", candidateId: scope.candidateId, artifactId,
    ...(purpose ? { purpose } : {}) });
  return {
    async loadPreIntentMaterialRun(candidateId: string, runId: string): Promise<PreIntentMaterialRun | null> {
      exact(candidateId, runId);
      return await call({ kind: "load-run" }) as PreIntentMaterialRun | null;
    },
    async loadOfficialLead(leadId: string): Promise<OfficialLeadRow | null> {
      uuid.parse(leadId);
      const lead = await call({ kind: "read-lead" }) as OfficialLeadRow;
      return lead?.leadId === leadId ? lead : null;
    },
    async readApprovedProfile(candidateId: string, artifactId: string): Promise<Buffer> {
      if (candidateId !== scope.candidateId) throw new Error("Owner material tenant changed");
      uuid.parse(artifactId);
      const result = await call({ kind: "read-profile", artifactId,
        objectKey: artifactObjectKey(candidateId, artifactId),
        encryptionContext: context(artifactId) }) as { encoding?: unknown; bytes?: unknown };
      if (result?.encoding !== "base64" || typeof result.bytes !== "string")
        throw new Error("Approved profile unavailable");
      const bytes = Buffer.from(result.bytes, "base64");
      if (!bytes.byteLength || bytes.byteLength > 256 * 1024
        || bytes.toString("base64") !== result.bytes)
        throw new Error("Approved profile unavailable");
      return bytes;
    },
    async putProviderInputs(candidateId: string, runId: string, artifactId: string,
      bytes: Uint8Array, attestationId: string): Promise<void> {
      exact(candidateId, runId);
      uuid.parse(attestationId);
      if (reservedCaptureArtifactId !== artifactId)
        throw new Error("Owner material attempt was not reserved");
      await mutate({ kind: "create-provider-inputs", attestationId, artifactId,
        objectKey: providerInputsObjectKey(candidateId, runId, artifactId),
        encryptionContext: context(artifactId, "provider-inputs"),
        bytesBase64: Buffer.from(bytes).toString("base64") },
      { operationKind: "create-provider-inputs", operationId: attestationId,
        attestationId, captureArtifactId: artifactId, artifactId,
        objectKey: providerInputsObjectKey(candidateId, runId, artifactId),
        contentSha256: createHash("sha256").update(bytes).digest("hex") }, "created");
    },
    async putVerifiedJobPdf(candidateId: string, runId: string, artifactId: string,
      bytes: Uint8Array, attestationId: string): Promise<void> {
      exact(candidateId, runId);
      uuid.parse(attestationId);
      if (!reservedCaptureArtifactId)
        throw new Error("Owner material attempt was not reserved");
      await mutate({ kind: "create-verified-pdf", attestationId, artifactId,
        objectKey: verifiedJobPdfObjectKey(candidateId, runId, artifactId),
        encryptionContext: context(artifactId, "verified-job-pdf"),
        bytesBase64: Buffer.from(bytes).toString("base64") },
      { operationKind: "create-verified-pdf", operationId: attestationId,
        attestationId, captureArtifactId: reservedCaptureArtifactId, artifactId,
        objectKey: verifiedJobPdfObjectKey(candidateId, runId, artifactId),
        contentSha256: createHash("sha256").update(bytes).digest("hex") }, "created");
    },
    async reserveProviderAttempt(record: VerifiedProviderMaterials,
      captureArtifactId: string): Promise<void> {
      exact(record.candidateId, record.runId);
      await mutate({ kind: "reserve-attempt", record, captureArtifactId },
        { operationKind: "reserve-attempt", operationId: record.attestationId,
          attestationId: record.attestationId, captureArtifactId,
          recordSha256: providerMaterialRecordSha256(record) }, "reserved");
      reservedCaptureArtifactId = captureArtifactId;
    },
    async commitProviderMaterials(record: VerifiedProviderMaterials,
      captureArtifactId: string, materialsSha256: string): Promise<void> {
      exact(record.candidateId, record.runId);
      await mutate({ kind: "commit-materials", record,
        captureArtifactId, materialsSha256 },
        { operationKind: "commit-materials", operationId: record.attestationId,
          attestationId: record.attestationId, captureArtifactId, materialsSha256,
          recordSha256: providerMaterialRecordSha256(record) },
        "committed");
    },
  };
}

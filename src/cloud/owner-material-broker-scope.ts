/** Pure, fail-closed tenant boundary for a future owner-material data broker.
 * The broker must authenticate the caller and load this binding itself; it
 * must never construct a binding from client-supplied task headers. */
import { z } from "zod";
import { artifactObjectKey, providerInputsObjectKey,
  verifiedJobPdfObjectKey } from "./candidate-vault.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/);
const secret = "Owner material broker scope was rejected";
const baseOperation = { candidateId: uuid, runId: uuid,
  leaseToken: uuid, taskArn };
const record = z.object({ candidateId: uuid, runId: uuid, leaseToken: uuid,
  attestationId: uuid, jobKey: z.string().regex(/^JOB#[a-f0-9]{64}$/),
  leadId: uuid }).passthrough();
const operationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["load-run", "read-lead"]),
    ...baseOperation }),
  z.strictObject({ kind: z.literal("reserve-attempt"), ...baseOperation,
    record, captureArtifactId: uuid }),
  z.strictObject({ kind: z.literal("commit-materials"), ...baseOperation,
    record, captureArtifactId: uuid, materialsSha256: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ kind: z.literal("read-profile"), ...baseOperation,
    artifactId: uuid, objectKey: z.string().min(1),
    encryptionContext: z.record(z.string(), z.string()) }),
  z.strictObject({ kind: z.enum(["create-provider-inputs", "create-verified-pdf"]),
    ...baseOperation, attestationId: uuid,
    artifactId: uuid, objectKey: z.string().min(1),
    encryptionContext: z.record(z.string(), z.string()),
    bytesBase64: z.string().max(3_000_000) }),
  z.strictObject({ kind: z.literal("mutation-status"), ...baseOperation,
    operationKind: z.enum(["reserve-attempt", "create-provider-inputs",
      "create-verified-pdf", "commit-materials"]),
    operationId: uuid, attestationId: uuid, captureArtifactId: uuid,
    recordSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    artifactId: uuid.optional(), objectKey: z.string().optional(),
    contentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    materialsSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
]);

export interface OwnerMaterialBrokerBinding {
  candidateId: string;
  runId: string;
  leaseToken: string;
  taskArn: string;
  expiresAtEpoch: number;
  /** Exact approved profile artifact from the current run; no prefix-wide read. */
  approvedProfileArtifactId: string;
  jobKey?: string;
  leadId?: string;
  reviewedLeadFingerprint?: string;
  reviewedPostingUrl?: string;
}

export type OwnerMaterialBrokerOperation =
  | { kind: "load-run" | "read-lead";
      candidateId: string; runId: string; leaseToken: string; taskArn: string }
  | { kind: "reserve-attempt" | "commit-materials";
      candidateId: string; runId: string; leaseToken: string; taskArn: string;
      record: Record<string, unknown>; captureArtifactId: string;
      materialsSha256?: string }
  | { kind: "read-profile" | "create-provider-inputs" | "create-verified-pdf";
      candidateId: string; runId: string; leaseToken: string; taskArn: string;
      artifactId: string; objectKey: string; encryptionContext: Record<string, string>;
      attestationId?: string; bytesBase64?: string }
  | { kind: "mutation-status"; candidateId: string; runId: string;
      leaseToken: string; taskArn: string; operationKind: "reserve-attempt"
        | "create-provider-inputs" | "create-verified-pdf" | "commit-materials";
      operationId: string; attestationId: string; captureArtifactId: string;
      recordSha256?: string | undefined;
      artifactId?: string | undefined; objectKey?: string | undefined;
      contentSha256?: string | undefined;
      materialsSha256?: string | undefined };

/** Returns an exact, immutable operation after verifying the task, lease,
 * artifact key, and KMS context. The data broker must re-read its durable
 * OWNER_TASK and lease rows before each irreversible operation. */
export function authorizeOwnerMaterialOperation(binding: OwnerMaterialBrokerBinding,
  operation: OwnerMaterialBrokerOperation, nowEpoch: number): Readonly<OwnerMaterialBrokerOperation> {
  const parsed = operationSchema.safeParse(operation);
  if (!parsed.success) throw new Error(secret);
  operation = parsed.data;
  const candidateId = uuid.parse(binding.candidateId);
  const runId = uuid.parse(binding.runId);
  const leaseToken = uuid.parse(binding.leaseToken);
  const callerTask = taskArn.parse(binding.taskArn);
  if (!Number.isSafeInteger(nowEpoch) || !Number.isSafeInteger(binding.expiresAtEpoch)
    || nowEpoch >= binding.expiresAtEpoch
    || operation.candidateId !== candidateId || operation.runId !== runId
    || operation.leaseToken !== leaseToken || operation.taskArn !== callerTask)
    throw new Error(secret);
  const approvedProfileId = uuid.parse(binding.approvedProfileArtifactId);
  if ("record" in operation) {
    if (operation.record.candidateId !== candidateId
      || operation.record.runId !== runId
      || operation.record.leaseToken !== leaseToken
      || operation.record.jobKey !== binding.jobKey
      || operation.record.leadId !== binding.leadId)
      throw new Error(secret);
  }
  if (operation.kind === "mutation-status") {
    if (operation.operationId !== operation.attestationId) throw new Error(secret);
    const create = operation.operationKind === "create-provider-inputs"
      || operation.operationKind === "create-verified-pdf";
    if (create) {
      if (!operation.artifactId || !operation.objectKey || !operation.contentSha256
        || operation.materialsSha256 !== undefined
        || operation.recordSha256 !== undefined) throw new Error(secret);
      const expected = operation.operationKind === "create-provider-inputs"
        ? providerInputsObjectKey(candidateId, runId, operation.artifactId)
        : verifiedJobPdfObjectKey(candidateId, runId, operation.artifactId);
      if (operation.objectKey !== expected) throw new Error(secret);
    } else if (!operation.recordSha256 || operation.artifactId !== undefined
      || operation.objectKey !== undefined
      || operation.contentSha256 !== undefined
      || (operation.operationKind === "commit-materials")
        !== (operation.materialsSha256 !== undefined)) throw new Error(secret);
    return Object.freeze({ ...operation });
  }
  if (!("artifactId" in operation)) return Object.freeze({ ...operation });
  const artifactId = uuid.parse(operation.artifactId);
  let exactKey: string;
  let purpose: string | undefined;
  switch (operation.kind) {
    case "read-profile":
      if (artifactId !== approvedProfileId) throw new Error(secret);
      exactKey = artifactObjectKey(candidateId, artifactId);
      break;
    case "create-provider-inputs":
      exactKey = providerInputsObjectKey(candidateId, runId, artifactId);
      purpose = "provider-inputs";
      break;
    case "create-verified-pdf":
      exactKey = verifiedJobPdfObjectKey(candidateId, runId, artifactId);
      purpose = "verified-job-pdf";
      break;
  }
  if (operation.objectKey !== exactKey) throw new Error(secret);
  if (operation.kind === "create-provider-inputs"
    || operation.kind === "create-verified-pdf") {
    if (!uuid.safeParse(operation.attestationId).success
      || typeof operation.bytesBase64 !== "string"
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(operation.bytesBase64)
      || Buffer.from(operation.bytesBase64, "base64").toString("base64")
        !== operation.bytesBase64) throw new Error(secret);
  }
  const expectedContext = { application: "openapply", version: "1",
    candidateId, artifactId, ...(purpose ? { purpose } : {}) };
  const context = operation.encryptionContext;
  if (Object.keys(context).length !== Object.keys(expectedContext).length
    || Object.entries(expectedContext).some(([key, value]) => context[key] !== value))
    throw new Error(secret);
  return Object.freeze({ ...operation, encryptionContext: Object.freeze({ ...context }) });
}

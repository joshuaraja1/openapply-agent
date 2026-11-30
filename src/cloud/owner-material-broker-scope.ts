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
const operationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["load-run", "reserve-attempt", "commit-materials"]),
    ...baseOperation }),
  z.strictObject({ kind: z.enum(["read-profile", "read-provider-inputs", "read-verified-pdf",
    "create-provider-inputs", "create-verified-pdf"]), ...baseOperation,
    artifactId: uuid, objectKey: z.string().min(1),
    encryptionContext: z.record(z.string(), z.string()) }),
]);

export interface OwnerMaterialBrokerBinding {
  candidateId: string;
  runId: string;
  leaseToken: string;
  taskArn: string;
  expiresAtEpoch: number;
  /** Exact approved profile artifact from the current run; no prefix-wide read. */
  approvedProfileArtifactId: string;
}

export type OwnerMaterialBrokerOperation =
  | { kind: "load-run" | "reserve-attempt" | "commit-materials";
      candidateId: string; runId: string; leaseToken: string; taskArn: string }
  | { kind: "read-profile" | "read-provider-inputs" | "read-verified-pdf"
      | "create-provider-inputs" | "create-verified-pdf";
      candidateId: string; runId: string; leaseToken: string; taskArn: string;
      artifactId: string; objectKey: string; encryptionContext: Record<string, string> };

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
  if (!("artifactId" in operation)) return Object.freeze({ ...operation });
  const artifactId = uuid.parse(operation.artifactId);
  let exactKey: string;
  let purpose: string | undefined;
  switch (operation.kind) {
    case "read-profile":
      if (artifactId !== approvedProfileId) throw new Error(secret);
      exactKey = artifactObjectKey(candidateId, artifactId);
      break;
    case "read-provider-inputs":
    case "create-provider-inputs":
      exactKey = providerInputsObjectKey(candidateId, runId, artifactId);
      purpose = "provider-inputs";
      break;
    case "read-verified-pdf":
    case "create-verified-pdf":
      exactKey = verifiedJobPdfObjectKey(candidateId, runId, artifactId);
      purpose = "verified-job-pdf";
      break;
  }
  if (operation.objectKey !== exactKey) throw new Error(secret);
  const expectedContext = { application: "openapply", version: "1",
    candidateId, artifactId, ...(purpose ? { purpose } : {}) };
  const context = operation.encryptionContext;
  if (Object.keys(context).length !== Object.keys(expectedContext).length
    || Object.entries(expectedContext).some(([key, value]) => context[key] !== value))
    throw new Error(secret);
  return Object.freeze({ ...operation, encryptionContext: Object.freeze({ ...context }) });
}

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import { CandidateVault } from "./candidate-vault.js";
import { DurableApplicationJournal } from "./durable-journal.js";
import { DynamoHostedRunAdmission } from "./aws-enqueue-ports.js";
import { KmsDataKeys, S3ArtifactStore } from "./aws-artifact-store.js";
import { verifyReservedGreenhouseReceipt, type EmployerConfirmationPort,
  type IndependentEmployerConfirmation } from "./trusted-receipt-verifier.js";

const uuid = z.uuid();
const request = z.strictObject({ candidateId: uuid, runId: uuid,
  leaseToken: uuid.optional() });
const attestation = z.strictObject({
  pk: z.string(), sk: z.string(),
  source: z.literal("first-party-greenhouse"),
  statusCode: z.number().int(), exactJobConfirmed: z.literal(true),
  receiptSha256: z.string().regex(/^[a-f0-9]{64}$/),
  job: z.strictObject({ provider: z.string(), employerId: z.string(), requisitionId: z.string() }),
});

/** Only a separately trusted employer-response capture service may write this
 * table. Browser tasks have neither table access nor verifier invoke rights. */
export class DynamoEmployerConfirmation implements EmployerConfirmationPort {
  constructor(private readonly db: DynamoDBDocumentClient, private readonly table: string) {}

  async lookup(candidateId: string, runId: string, _job: IndependentEmployerConfirmation["job"],
    receiptSha256: string): Promise<IndependentEmployerConfirmation | null> {
    const pk = `CANDIDATE#${uuid.parse(candidateId).toLowerCase()}`;
    const sk = `RUN#${uuid.parse(runId).toLowerCase()}#RECEIPT#${receiptSha256}`;
    const result = await this.db.send(new GetCommand({ TableName: this.table,
      Key: { pk, sk }, ConsistentRead: true }));
    if (!result.Item) return null;
    const parsed = attestation.safeParse(result.Item);
    if (!parsed.success || parsed.data.pk !== pk || parsed.data.sk !== sk) return null;
    return parsed.data;
  }
}

/** IAM operator invocation only. No public URL, task invoke grant, or task
 * capability. The first-party attestation table is deliberately empty until a
 * separately reviewed capture source is provisioned, so this fails closed. */
export async function handler(event: unknown) {
  const { candidateId, runId, leaseToken } = request.parse(event);
  const ledger = process.env.RUN_LEDGER_TABLE_NAME;
  const attestations = process.env.EMPLOYER_ATTESTATION_TABLE_NAME;
  const bucket = process.env.ARTIFACT_BUCKET;
  const kmsKey = process.env.ARTIFACT_KMS_KEY_ARN;
  if (!ledger || !attestations || !bucket || !kmsKey) throw new Error("Verifier is not configured");
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return verifyReservedGreenhouseReceipt(candidateId, runId, {
    admission: new DynamoHostedRunAdmission(db, ledger),
    journal: new DurableApplicationJournal(db, ledger),
    vault: new CandidateVault(new KmsDataKeys(new KMSClient({}), kmsKey),
      new S3ArtifactStore(new S3Client({}), bucket)),
    employer: new DynamoEmployerConfirmation(db, attestations),
  }, leaseToken);
}

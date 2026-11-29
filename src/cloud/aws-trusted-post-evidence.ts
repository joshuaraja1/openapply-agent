import { createHash } from "node:crypto";
import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { TransactWriteCommand, type DynamoDBDocumentClient }
  from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import type { CandidateVault } from "./candidate-vault.js";
import { officialJobKey } from "./durable-journal.js";
import { GreenhouseReceiptVerifier } from "./greenhouse-receipt.js";
import type { TrustedEmployerPostPorts, TrustedPostBinding } from "./trusted-employer-post.js";

const uuid = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const MAX_RECEIPT_BYTES = 8_000;
/** Maximum Lambda execution (900s) plus clock and S3 completion margin. A
 * capture service using this writer must have a <=900s hard runtime limit. */
export const RECEIPT_WRITE_HOLD_SECONDS = 960;

type EvidencePorts = Pick<TrustedEmployerPostPorts,
  "writeReceiptCreateOnly" | "attestCreateOnly" | "triggerVerifier">;

function exactBinding(binding: TrustedPostBinding) {
  const candidateId = uuid.parse(binding.candidateId);
  const runId = uuid.parse(binding.runId);
  const leaseToken = uuid.parse(binding.leaseToken);
  const artifactId = uuid.parse(binding.receiptArtifactId);
  if ([candidateId, runId, leaseToken, artifactId].some(id => id !== id.toLowerCase())
    || binding.job.provider.toLowerCase() !== "greenhouse"
    || !/^[a-zA-Z0-9_-]{1,80}$/.test(binding.job.employerId)
    || !/^\d{1,20}$/.test(binding.job.requisitionId)) {
    throw new Error("Trusted receipt binding is unavailable");
  }
  const url = new URL(binding.postUrl);
  if (url.protocol !== "https:" || !["boards.greenhouse.io", "job-boards.greenhouse.io"]
    .includes(url.hostname) || url.username || url.password || url.port || url.search || url.hash
    || url.pathname !== `/${binding.job.employerId}/jobs/${binding.job.requisitionId}/apply`) {
    throw new Error("Trusted receipt destination is unavailable");
  }
  return { candidateId, runId, leaseToken, artifactId,
    pk: `CANDIDATE#${candidateId}`, jobKey: officialJobKey(binding.job) };
}

/** Only a separately trusted capture identity may construct this adapter.
 * The browser task must not receive the S3/KMS write, attestation Put, or
 * verifier Invoke permissions. This adapter is not wired to any deployed
 * sender while the exact-job employer response parser lacks a consented fixture. */
export class AwsTrustedPostEvidence implements EvidencePorts {
  constructor(private readonly db: DynamoDBDocumentClient,
    private readonly ledgerTable: string,
    private readonly attestationTable: string,
    private readonly vault: Pick<CandidateVault, "putReceipt" | "readReceipt">,
    private readonly lambda: Pick<LambdaClient, "send">,
    private readonly verifierArn: string) {
    if (!ledgerTable.trim() || !attestationTable.trim() || ledgerTable === attestationTable
      || !/^arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9-_]+$/.test(verifierArn)) {
      throw new Error("Trusted receipt evidence is not configured");
    }
  }

  async writeReceiptCreateOnly(binding: TrustedPostBinding, plaintext: Uint8Array): Promise<void> {
    const id = exactBinding(binding);
    if (plaintext.byteLength < 1 || plaintext.byteLength > MAX_RECEIPT_BYTES
      || !await new GreenhouseReceiptVerifier().verify({ job: binding.job, evidence: plaintext },
        binding.job)) {
      throw new Error("Exact-job receipt is unavailable");
    }
    // Reserve before KMS/S3. This transaction and the deletion tombstone
    // serialize on DELETED, so deletion can never purge while a late receipt
    // write is still permitted. Keep the row after errors/crashes: the
    // deletion worker waits through the bounded capture runtime, then purges
    // every version of the exact candidate prefix.
    const nowEpoch = Math.floor(Date.now() / 1000);
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.ledgerTable, Key: { pk: id.pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: id.pk, sk: `EMPLOYER_SEND#${id.runId}` },
        ConditionExpression: "#state=:claimed AND candidateId=:candidate AND runId=:run AND jobKey=:job AND postUrl=:url AND leaseToken=:lease AND receiptArtifactId=:artifact",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":claimed": "claimed", ":candidate": id.candidateId,
          ":run": id.runId, ":job": id.jobKey, ":url": binding.postUrl,
          ":lease": id.leaseToken, ":artifact": id.artifactId } } },
      { Put: { TableName: this.attestationTable,
        Item: { pk: id.pk, sk: `RECEIPT_WRITE#${id.runId}`,
          candidateId: id.candidateId, runId: id.runId, artifactId: id.artifactId,
          leaseToken: id.leaseToken, expiresAt: nowEpoch + RECEIPT_WRITE_HOLD_SECONDS },
        ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
    await this.vault.putReceipt(id.candidateId, id.runId, id.artifactId, plaintext);
  }

  async attestCreateOnly(binding: TrustedPostBinding, receiptSha256: string,
    responseStatus: number): Promise<void> {
    const id = exactBinding(binding);
    const sha256 = digest.parse(receiptSha256);
    if (!Number.isInteger(responseStatus) || responseStatus < 200 || responseStatus >= 300) {
      throw new Error("Employer response is not successful");
    }
    // The attestation is tied to the exact encrypted object just written by
    // this trusted service, rather than a digest supplied by the browser.
    const plaintext = await this.vault.readReceipt(id.candidateId, id.runId, id.artifactId);
    try {
      if (plaintext.byteLength < 1 || plaintext.byteLength > MAX_RECEIPT_BYTES
        || createHash("sha256").update(plaintext).digest("hex") !== sha256
        || !await new GreenhouseReceiptVerifier().verify({ job: binding.job,
          evidence: plaintext }, binding.job)) {
        throw new Error("Reserved receipt does not match trusted capture");
      }
    } finally {
      plaintext.fill(0);
    }
    await this.db.send(new TransactWriteCommand({ TransactItems: [
      { ConditionCheck: { TableName: this.ledgerTable, Key: { pk: id.pk, sk: "DELETED" },
        ConditionExpression: "attribute_not_exists(pk)" } },
      { ConditionCheck: { TableName: this.ledgerTable,
        Key: { pk: id.pk, sk: `EMPLOYER_SEND#${id.runId}` },
        ConditionExpression: "#state=:claimed AND candidateId=:candidate AND runId=:run AND jobKey=:job AND postUrl=:url AND leaseToken=:lease AND receiptArtifactId=:artifact",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":claimed": "claimed", ":candidate": id.candidateId,
          ":run": id.runId, ":job": id.jobKey, ":url": binding.postUrl,
          ":lease": id.leaseToken, ":artifact": id.artifactId } } },
      { ConditionCheck: { TableName: this.attestationTable,
        Key: { pk: id.pk, sk: `RECEIPT_WRITE#${id.runId}` },
        ConditionExpression: "candidateId=:candidate AND runId=:run AND artifactId=:artifact AND leaseToken=:lease AND expiresAt>:now",
        ExpressionAttributeValues: { ":candidate": id.candidateId, ":run": id.runId,
          ":artifact": id.artifactId, ":lease": id.leaseToken,
          ":now": Math.floor(Date.now() / 1000) } } },
      { ConditionCheck: { TableName: this.ledgerTable, Key: { pk: id.pk, sk: id.jobKey },
        ConditionExpression: "(#state=:intent OR #state=:uncertain) AND runId=:run AND receiptArtifactId=:artifact AND attribute_not_exists(receiptSha256)",
        ExpressionAttributeNames: { "#state": "state" },
        ExpressionAttributeValues: { ":intent": "submit_intent", ":uncertain": "uncertain",
          ":run": id.runId, ":artifact": id.artifactId } } },
      { Put: { TableName: this.attestationTable,
        Item: { pk: id.pk, sk: `RUN#${id.runId}#RECEIPT#${sha256}`,
          source: "first-party-greenhouse", statusCode: responseStatus,
          exactJobConfirmed: true, receiptSha256: sha256, job: binding.job },
        ConditionExpression: "attribute_not_exists(pk)" } },
    ] }));
  }

  async triggerVerifier(candidateId: string, runId: string, leaseToken: string): Promise<void> {
    const response = await this.lambda.send(new InvokeCommand({
      FunctionName: this.verifierArn,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify({ candidateId: uuid.parse(candidateId),
        runId: uuid.parse(runId), leaseToken: uuid.parse(leaseToken) })),
    }));
    if (response.StatusCode !== 200 || response.FunctionError ||
        !response.Payload || response.Payload.byteLength === 0 ||
        response.Payload.byteLength > 64) {
      throw new Error("Trusted receipt verifier invocation failed");
    }
    let result: unknown;
    try {
      result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response.Payload));
    } catch {
      throw new Error("Trusted receipt verifier returned an invalid result");
    }
    if (result !== "confirmed") {
      throw new Error("Trusted receipt verifier did not confirm the exact job");
    }
  }
}

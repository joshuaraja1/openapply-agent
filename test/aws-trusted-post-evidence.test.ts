import { createHash } from "node:crypto";
import { InvokeCommand } from "@aws-sdk/client-lambda";
import { TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { AwsTrustedPostEvidence, RECEIPT_WRITE_HOLD_SECONDS }
  from "../src/cloud/aws-trusted-post-evidence.js";
import type { CandidateVault } from "../src/cloud/candidate-vault.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import type { TrustedPostBinding } from "../src/cloud/trusted-employer-post.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const artifactId = "00000000-0000-4000-8000-000000000004";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const postUrl = "https://boards.greenhouse.io/acme/jobs/123456/apply";
const verifierArn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-trusted-receipt-verifier";
const binding = { candidateId, runId, leaseToken, receiptArtifactId: artifactId,
  job, postUrl } as TrustedPostBinding;
const receipt = () => Buffer.from(JSON.stringify({ version: 1, job, url: postUrl,
  confirmation: "Application 123456 received" }));

function fixture() {
  let saved: Buffer | undefined;
  let lastRead: Buffer | undefined;
  const vault = {
    putReceipt: vi.fn(async (_candidate: string, _run: string, _artifact: string,
      bytes: Uint8Array) => { saved = Buffer.from(bytes); }),
    readReceipt: vi.fn(async () => { lastRead = Buffer.from(saved ?? receipt()); return lastRead; }),
  };
  const db = { send: vi.fn(async (command: unknown): Promise<Record<string, unknown>> => {
    if (command instanceof TransactWriteCommand) return {};
    throw new Error("Unexpected Dynamo command");
  }) };
  const lambda = { send: vi.fn(async (_command: unknown): Promise<{
    StatusCode: number; FunctionError?: string; Payload?: Uint8Array;
  }> => ({ StatusCode: 200, Payload: Buffer.from('"confirmed"') })) };
  const adapter = new AwsTrustedPostEvidence(db as never, "run-ledger", "attestations",
    vault as unknown as CandidateVault, lambda as never, verifierArn);
  return { adapter, db, vault, lambda, saved: () => saved, lastRead: () => lastRead };
}

describe("trusted capture receipt evidence adapter", () => {
  it("writes the exact reserved encrypted receipt, creates one claim-bound attestation, and invokes verifier", async () => {
    const f = fixture();
    const bytes = receipt();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const beforeWriteEpoch = Math.floor(Date.now() / 1000);
    await f.adapter.writeReceiptCreateOnly(binding, bytes);
    const afterWriteEpoch = Math.floor(Date.now() / 1000);
    expect(f.vault.putReceipt).toHaveBeenCalledWith(candidateId, runId, artifactId, bytes);
    expect(f.saved()).toEqual(bytes);
    const reservation = f.db.send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(reservation.input.TransactItems).toHaveLength(3);
    expect(reservation.input.TransactItems?.[0]?.ConditionCheck?.Key)
      .toEqual({ pk: `CANDIDATE#${candidateId}`, sk: "DELETED" });
    expect(reservation.input.TransactItems?.[2]?.Put?.Item).toMatchObject({
      pk: `CANDIDATE#${candidateId}`, sk: `RECEIPT_WRITE#${runId}`,
      candidateId, runId, artifactId, leaseToken,
    });
    expect(reservation.input.TransactItems?.[2]?.Put?.TableName).toBe("attestations");
    const expiresAt = reservation.input.TransactItems?.[2]?.Put?.Item?.expiresAt as number;
    expect(expiresAt).toBeGreaterThanOrEqual(beforeWriteEpoch + RECEIPT_WRITE_HOLD_SECONDS);
    expect(expiresAt).toBeLessThanOrEqual(afterWriteEpoch + RECEIPT_WRITE_HOLD_SECONDS);
    expect(reservation.input.TransactItems?.[2]?.Put?.ConditionExpression)
      .toBe("attribute_not_exists(pk)");
    await f.adapter.attestCreateOnly(binding, sha256, 200);
    expect(f.lastRead()).toEqual(Buffer.alloc(bytes.length));
    const transaction = f.db.send.mock.calls.find(([command]) =>
      command instanceof TransactWriteCommand && command.input.TransactItems?.length === 5)
      ?.[0] as TransactWriteCommand;
    expect(transaction).toBeDefined();
    const entries = transaction.input.TransactItems!;
    expect(entries).toHaveLength(5);
    expect(entries[0]?.ConditionCheck?.Key).toEqual({ pk: `CANDIDATE#${candidateId}`, sk: "DELETED" });
    expect(entries[1]?.ConditionCheck?.Key).toEqual({ pk: `CANDIDATE#${candidateId}`,
      sk: `EMPLOYER_SEND#${runId}` });
    expect(entries[1]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":lease": leaseToken, ":artifact": artifactId, ":url": postUrl,
    });
    expect(entries[2]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":run": runId, ":artifact": artifactId, ":lease": leaseToken,
    });
    expect(entries[2]?.ConditionCheck?.TableName).toBe("attestations");
    expect(entries[3]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":run": runId, ":artifact": artifactId,
    });
    expect(entries[4]?.Put?.Item).toEqual({
      pk: `CANDIDATE#${candidateId}`, sk: `RUN#${runId}#RECEIPT#${sha256}`,
      source: "first-party-greenhouse", statusCode: 200, exactJobConfirmed: true,
      receiptSha256: sha256, job,
    });
    expect(entries[4]?.Put?.ConditionExpression).toBe("attribute_not_exists(pk)");
    await f.adapter.triggerVerifier(candidateId, runId, leaseToken);
    const invocation = f.lambda.send.mock.calls[0]?.[0];
    expect(invocation).toBeInstanceOf(InvokeCommand);
    const input = (invocation as InvokeCommand).input;
    expect(input.FunctionName).toBe(verifierArn);
    expect(input.InvocationType).toBe("RequestResponse");
    expect(JSON.parse(Buffer.from(input.Payload as Uint8Array).toString("utf8")))
      .toEqual({ candidateId, runId, leaseToken });
  });

  it("rejects a missing or mismatched durable send claim before S3 write", async () => {
    const f = fixture();
    f.db.send.mockRejectedValueOnce(new Error("TransactionCanceledException"));
    await expect(f.adapter.writeReceiptCreateOnly(binding, receipt()))
      .rejects.toThrow("TransactionCanceledException");
    const transaction = f.db.send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(transaction.input.TransactItems?.[1]?.ConditionCheck?.ExpressionAttributeValues)
      .toMatchObject({ ":job": officialJobKey(job), ":lease": leaseToken,
        ":artifact": artifactId, ":url": postUrl });
    expect(f.vault.putReceipt).not.toHaveBeenCalled();
  });

  it("does not write a receipt after the deletion fence appears", async () => {
    const f = fixture();
    f.db.send.mockRejectedValueOnce(new Error("TransactionCanceledException"));
    await expect(f.adapter.writeReceiptCreateOnly(binding, receipt()))
      .rejects.toThrow("TransactionCanceledException");
    const transaction = f.db.send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(transaction.input.TransactItems?.[0]?.ConditionCheck).toMatchObject({
      Key: { pk: `CANDIDATE#${candidateId}`, sk: "DELETED" },
      ConditionExpression: "attribute_not_exists(pk)",
    });
    expect(f.vault.putReceipt).not.toHaveBeenCalled();
  });

  it("does not persist a generic thank-you or another job as exact-job evidence", async () => {
    const f = fixture();
    const generic = Buffer.from(JSON.stringify({ version: 1, job, url: postUrl,
      confirmation: "Thanks for applying" }));
    const wrongJob = Buffer.from(JSON.stringify({ version: 1,
      job: { ...job, requisitionId: "654321" }, url: postUrl,
      confirmation: "Application 654321 received" }));
    await expect(f.adapter.writeReceiptCreateOnly(binding, generic))
      .rejects.toThrow("Exact-job receipt is unavailable");
    await expect(f.adapter.writeReceiptCreateOnly(binding, wrongJob))
      .rejects.toThrow("Exact-job receipt is unavailable");
    expect(f.db.send).not.toHaveBeenCalled();
    expect(f.vault.putReceipt).not.toHaveBeenCalled();
  });

  it("leaves a durable reservation when deletion races a delayed S3 write", async () => {
    const f = fixture();
    let finishWrite!: () => void;
    const delayed = new Promise<void>(resolve => { finishWrite = resolve; });
    f.vault.putReceipt.mockImplementationOnce(async () => { await delayed; });
    const writing = f.adapter.writeReceiptCreateOnly(binding, receipt());
    // The reservation is committed before the S3 put begins. A concurrent
    // tombstone cannot permit the later attestation transaction.
    await vi.waitFor(() => expect(f.vault.putReceipt).toHaveBeenCalledOnce());
    const reserve = f.db.send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(reserve.input.TransactItems?.[2]?.Put?.Item?.sk)
      .toBe(`RECEIPT_WRITE#${runId}`);
    finishWrite();
    await writing;
    f.db.send.mockRejectedValueOnce(new Error("TransactionCanceledException"));
    await expect(f.adapter.attestCreateOnly(binding,
      createHash("sha256").update(receipt()).digest("hex"), 200))
      .rejects.toThrow("TransactionCanceledException");
    const attest = f.db.send.mock.calls.at(-1)?.[0] as TransactWriteCommand;
    expect(attest.input.TransactItems?.[0]?.ConditionCheck?.Key)
      .toEqual({ pk: `CANDIDATE#${candidateId}`, sk: "DELETED" });
    expect(f.lambda.send).not.toHaveBeenCalled();
    expect(f.vault.putReceipt).toHaveBeenCalledOnce();
  });

  it("keeps the reservation after S3 failure and refuses a second write", async () => {
    const f = fixture();
    f.vault.putReceipt.mockRejectedValueOnce(new Error("S3 timeout"));
    await expect(f.adapter.writeReceiptCreateOnly(binding, receipt()))
      .rejects.toThrow("S3 timeout");
    const first = f.db.send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(first.input.TransactItems?.[2]?.Put?.ConditionExpression)
      .toBe("attribute_not_exists(pk)");
    f.db.send.mockRejectedValueOnce(new Error("TransactionCanceledException"));
    await expect(f.adapter.writeReceiptCreateOnly(binding, receipt()))
      .rejects.toThrow("TransactionCanceledException");
    expect(f.vault.putReceipt).toHaveBeenCalledOnce();
    expect(f.lambda.send).not.toHaveBeenCalled();
  });

  it("rejects digest mismatch and invalid employer status without writing attestation", async () => {
    const f = fixture();
    await f.adapter.writeReceiptCreateOnly(binding, receipt());
    await expect(f.adapter.attestCreateOnly(binding, "0".repeat(64), 200))
      .rejects.toThrow("Reserved receipt does not match");
    await expect(f.adapter.attestCreateOnly(binding,
      createHash("sha256").update(receipt()).digest("hex"), 302))
      .rejects.toThrow("Employer response is not successful");
    expect(f.db.send.mock.calls.filter(([command]) => command instanceof TransactWriteCommand))
      .toHaveLength(1); // the pre-write reservation only
  });

  it("does not turn a verifier error into a successful capture", async () => {
    const f = fixture();
    f.lambda.send.mockResolvedValueOnce({ StatusCode: 200, FunctionError: "Unhandled" });
    await expect(f.adapter.triggerVerifier(candidateId, runId, leaseToken))
      .rejects.toThrow("verifier invocation failed");
    expect(f.lambda.send).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "reconciliation result", payload: Buffer.from('"needs_reconciliation"') },
    { name: "empty result", payload: new Uint8Array() },
    { name: "malformed result", payload: Buffer.from("{not json") },
    { name: "unexpected result", payload: Buffer.from('{"status":"confirmed"}') },
  ])("fails closed on a verifier $name", async ({ payload }) => {
    const f = fixture();
    f.lambda.send.mockResolvedValueOnce({ StatusCode: 200, Payload: payload });
    await expect(f.adapter.triggerVerifier(candidateId, runId, leaseToken)).rejects.toThrow();
  });
});

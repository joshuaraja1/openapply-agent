import { createHash } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { DynamoEmployerConfirmation } from "../src/cloud/aws-trusted-receipt-verifier-lambda.js";
import { verifyReservedGreenhouseReceipt, type TrustedReceiptPorts } from
  "../src/cloud/trusted-receipt-verifier.js";

const candidateId = "4fd29cf4-edda-4e66-9440-172c167bb0aa";
const runId = "621e5016-1649-43b2-b97c-79219a9ac703";
const artifactId = "5e0e71de-a271-41b7-847d-df2a59b487fe";
const activeLeaseToken = ["6e38463a", "b47e", "4830", "b2cc", "a1c541ad9aaa"].join("-");
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "12345" };
const receipt = () => Buffer.from(JSON.stringify({ version: 1, job,
  url: "https://boards.greenhouse.io/acme/jobs/12345",
  confirmation: "Application 12345 received" }));

function fixture(bytes = receipt()) {
  const digest = createHash("sha256").update(bytes).digest("hex");
  const admission = { loadIdentity: vi.fn(async () => ({ consentVersion: 3, job })) };
  const vault = { readReceipt: vi.fn(async () => Buffer.from(bytes)) };
  const employer = { lookup: vi.fn(async () => ({ source: "first-party-greenhouse" as const,
    statusCode: 200, job, receiptSha256: digest, exactJobConfirmed: true })) };
  const journal = {
    readSubmission: vi.fn(async () => ({ status: "needs_reconciliation" as const,
      receiptArtifactId: artifactId, runId })),
    acquireLease: vi.fn(async () => "6e38463a-b47e-4830-b2cc-a1c541ad9aaa"),
    confirmTrustedReceipt: vi.fn(async () => true),
    releaseLease: vi.fn(async () => {}),
  };
  const ports = { admission, vault, employer, journal } as unknown as TrustedReceiptPorts;
  return { ports, admission, vault, employer, journal, digest };
}

describe("trusted Greenhouse receipt reconciliation", () => {
  it("looks up only the exact candidate and run attestation partition", async () => {
    const digest = "a".repeat(64);
    const pk = `CANDIDATE#${candidateId}`;
    const sk = `RUN#${runId}#RECEIPT#${digest}`;
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      ? { Item: { pk, sk, source: "first-party-greenhouse", statusCode: 200,
        exactJobConfirmed: true, receiptSha256: digest, job } } : {});
    const store = new DynamoEmployerConfirmation({ send } as never, "attestations");
    expect(await store.lookup(candidateId, runId, job, digest)).toMatchObject({ job });
    const lookup = send.mock.calls[0]?.[0] as GetCommand;
    expect(lookup.input).toMatchObject({ TableName: "attestations", Key: { pk, sk },
      ConsistentRead: true });
  });
  it("hashes the decrypted reserved object and confirms under a fresh lease", async () => {
    const f = fixture();
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports)).toBe("confirmed");
    expect(f.vault.readReceipt).toHaveBeenCalledWith(candidateId, runId, artifactId);
    expect(f.employer.lookup).toHaveBeenCalledWith(candidateId, runId, job, f.digest);
    expect(f.journal.confirmTrustedReceipt).toHaveBeenCalledWith(candidateId,
      "6e38463a-b47e-4830-b2cc-a1c541ad9aaa", runId, 3, job,
      { artifactId, sha256: f.digest });
    expect(f.journal.releaseLease).toHaveBeenCalledOnce();
  });

  it("confirms under the sender's active lease without a second acquisition", async () => {
    const f = fixture();
    f.journal.acquireLease.mockResolvedValueOnce(null as never);
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports,
      activeLeaseToken)).toBe("confirmed");
    expect(f.journal.acquireLease).not.toHaveBeenCalled();
    expect(f.journal.confirmTrustedReceipt).toHaveBeenCalledWith(candidateId,
      activeLeaseToken, runId, 3, job, { artifactId, sha256: f.digest });
    expect(f.journal.releaseLease).not.toHaveBeenCalled();
  });

  it("keeps a stale sender lease uncertain and leaves the owner lease untouched", async () => {
    const f = fixture();
    f.journal.confirmTrustedReceipt.mockResolvedValueOnce(false);
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports,
      "00000000-0000-4000-8000-000000000099")).toBe("needs_reconciliation");
    expect(f.journal.acquireLease).not.toHaveBeenCalled();
    expect(f.journal.releaseLease).not.toHaveBeenCalled();
  });

  it("keeps missing, undecryptable, and unreserved objects unconfirmed", async () => {
    const f = fixture();
    f.vault.readReceipt.mockRejectedValueOnce(new Error("No such key"));
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    f.vault.readReceipt.mockRejectedValueOnce(new Error("AES-GCM tag failed"));
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    f.journal.readSubmission.mockResolvedValueOnce({ status: "needs_reconciliation",
      receiptArtifactId: artifactId, runId: "c7f715df-0f49-4be7-a529-40c8ca660f92" });
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    expect(f.journal.confirmTrustedReceipt).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong job", { job: { ...job, requisitionId: "54321" } }],
    ["changed URL", { url: "https://boards.greenhouse.io/acme/jobs/54321" }],
    ["generic thanks", { confirmation: "Thanks for applying" }],
    ["validation error", { confirmation: "Validation error on application 12345" }],
  ])("rejects %s receipt content", async (_name, changes) => {
    const bytes = Buffer.from(JSON.stringify({ version: 1, job,
      url: "https://boards.greenhouse.io/acme/jobs/12345",
      confirmation: "Application 12345 received", ...changes }));
    const f = fixture(bytes);
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    expect(f.employer.lookup).not.toHaveBeenCalled();
    expect(f.journal.confirmTrustedReceipt).not.toHaveBeenCalled();
  });

  it("does not accept a browser-authored receipt without independent first-party evidence", async () => {
    const f = fixture();
    f.employer.lookup.mockResolvedValueOnce(null as never);
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    f.employer.lookup.mockResolvedValueOnce({ source: "first-party-greenhouse",
      statusCode: 200, job: { ...job, requisitionId: "54321" },
      receiptSha256: f.digest, exactJobConfirmed: true });
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    f.employer.lookup.mockResolvedValueOnce({ source: "first-party-greenhouse",
      statusCode: 200, job, receiptSha256: "0".repeat(64), exactJobConfirmed: true });
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    f.employer.lookup.mockResolvedValueOnce({ source: "first-party-greenhouse",
      statusCode: 422, job, receiptSha256: f.digest, exactJobConfirmed: true });
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    expect(f.journal.confirmTrustedReceipt).not.toHaveBeenCalled();
  });

  it("leaves a post-click crash pending until it can acquire a new lease", async () => {
    const f = fixture();
    f.journal.acquireLease.mockResolvedValueOnce(null as never);
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("needs_reconciliation");
    expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports))
      .toBe("confirmed");
    expect(f.journal.confirmTrustedReceipt).toHaveBeenCalledOnce();
  });

  it("accepts repeated delivery idempotently without another click or confirmation write", async () => {
    const f = fixture();
    f.journal.readSubmission.mockResolvedValue({ status: "confirmed",
      receiptArtifactId: artifactId, runId } as never);
    for (let i = 0; i < 1_000; i++) {
      expect(await verifyReservedGreenhouseReceipt(candidateId, runId, f.ports)).toBe("confirmed");
    }
    expect(f.vault.readReceipt).not.toHaveBeenCalled();
    expect(f.journal.confirmTrustedReceipt).not.toHaveBeenCalled();
  });
});

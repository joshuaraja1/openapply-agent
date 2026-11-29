import { createHash } from "node:crypto";
import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { DynamoTrustedApprovedFormReader }
  from "../src/cloud/trusted-approved-form-reader.js";
import type { TrustedPostBinding } from "../src/cloud/trusted-employer-post.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const receiptArtifactId = "00000000-0000-4000-8000-000000000005";
const artifactId = "00000000-0000-4000-8000-000000000006";
const attestationId = "00000000-0000-4000-8000-000000000007";
const now = 1_800_000_000;
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const postUrl = "https://boards.greenhouse.io/acme/jobs/123456/apply";
const binding = { candidateId, runId, leaseToken, leadId, receiptArtifactId,
  job, subjectId: "user-1", consentVersion: 1, postUrl,
  approvedFormArtifactId: artifactId } as TrustedPostBinding;
const manifest = { candidateId, runId, leaseToken, leadId,
  jobKey: officialJobKey(job), consentVersion: 1, postUrl,
  answers: [{ name: "first_name", value: "Taylor" }], providerTokens: [], files: [] };

function fixture(approved: unknown = manifest) {
  const source = Buffer.from(JSON.stringify(approved));
  const row = { pk: `CANDIDATE#${candidateId}`, sk: `APPROVED_FORM_MANIFEST#${runId}`,
    version: 1, artifactId, sha256: createHash("sha256").update(source).digest("hex"),
    candidateId, runId, subjectId: "user-1", jobKey: officialJobKey(job), leadId,
    receiptArtifactId, leaseToken, consentVersion: 1, postUrl };
  let current: Record<string, unknown> = row;
  const send = vi.fn(async (command: unknown) => {
    expect(command).toBeInstanceOf(GetCommand);
    expect((command as GetCommand).input).toMatchObject({
      TableName: "run-ledger", Key: { pk: row.pk, sk: row.sk }, ConsistentRead: true });
    return { Item: current };
  });
  const readApprovedFormVerified = vi.fn(async () => source);
  const reader = new DynamoTrustedApprovedFormReader(
    { send } as unknown as DynamoDBDocumentClient, "run-ledger",
    { readApprovedFormVerified } as never, () => now * 1000);
  return { row, source, send, readApprovedFormVerified, reader,
    binding: { ...binding, approvedFormSha256: row.sha256 },
    change: (patch: Record<string, unknown>) => { current = { ...current, ...patch }; } };
}

describe("trusted encrypted approved form reader", () => {
  it("binds a committed manifest to the exact current run and clears plaintext", async () => {
    const f = fixture();
    expect(await f.reader.loadApprovedFormManifest(f.binding)).toEqual(manifest);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.readApprovedFormVerified).toHaveBeenCalledWith(candidateId, runId,
      artifactId, f.row.sha256);
    expect(f.source.every(byte => byte === 0)).toBe(true);
  });

  it("rejects a changed lease before decrypting", async () => {
    const f = fixture();
    expect(await f.reader.loadApprovedFormManifest({ ...f.binding,
      leaseToken: "00000000-0000-4000-8000-000000000099" })).toBeNull();
    expect(f.readApprovedFormVerified).not.toHaveBeenCalled();
  });

  it("rejects an unexpected cookie and clears decrypted bytes", async () => {
    const f = fixture({ ...manifest, cookie: "browser-session=unsafe" });
    expect(await f.reader.loadApprovedFormManifest(f.binding)).toBeNull();
    expect(f.source.every(byte => byte === 0)).toBe(true);
  });

  it("rejects stale provider materials before decrypting", async () => {
    const f = fixture();
    f.change({ providerMaterials: { attestationId,
      sha256: "a".repeat(64), capturedAtEpoch: now - 620, expiresAtEpoch: now - 20 } });
    expect(await f.reader.loadApprovedFormManifest(f.binding)).toBeNull();
    expect(f.readApprovedFormVerified).not.toHaveBeenCalled();
  });

  it("rejects provider materials that expire while the artifact is read", async () => {
    const f = fixture();
    const materials = { attestationId,
      sha256: createHash("sha256").update(JSON.stringify({
        providerTokens: manifest.providerTokens, files: manifest.files })).digest("hex"),
      capturedAtEpoch: now - 590, expiresAtEpoch: now + 1 };
    f.change({ providerMaterials: materials });
    let calls = 0;
    const reader = new DynamoTrustedApprovedFormReader(
      { send: f.send } as unknown as DynamoDBDocumentClient, "run-ledger",
      { readApprovedFormVerified: f.readApprovedFormVerified } as never,
      () => (now + calls++) * 1000);
    expect(await reader.loadApprovedFormManifest(f.binding)).toBeNull();
    expect(f.readApprovedFormVerified).toHaveBeenCalledOnce();
    expect(f.source.every(byte => byte === 0)).toBe(true);
  });

  it("rejects a manifest row changed during decryption", async () => {
    const f = fixture();
    f.readApprovedFormVerified.mockImplementation(async () => {
      f.change({ sha256: "b".repeat(64) });
      return f.source;
    });
    expect(await f.reader.loadApprovedFormManifest(f.binding)).toBeNull();
    expect(f.source.every(byte => byte === 0)).toBe(true);
  });

  it("rejects unbacked provider tokens and duplicate answer names", async () => {
    const unbacked = fixture({ ...manifest,
      providerTokens: [{ name: "authenticity_token", value: "token" }] });
    expect(await unbacked.reader.loadApprovedFormManifest(unbacked.binding)).toBeNull();
    const duplicate = fixture({ ...manifest, answers: [
      { name: "first_name", value: "Taylor" }, { name: "first_name", value: "Another" }] });
    expect(await duplicate.reader.loadApprovedFormManifest(duplicate.binding)).toBeNull();
  });
});

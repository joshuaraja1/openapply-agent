import { describe, expect, it, vi } from "vitest";
import { AssumeRoleCommand, type STSClient } from "@aws-sdk/client-sts";
import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { candidateArtifactSessionPolicy, issueCandidateArtifactCredentials,
  mintArtifactRunCapability, storeEncryptedHandoff, storeEncryptedReceipt, verifyArtifactRunCapability } from "../src/cloud/artifact-credential-broker.js";
import { requestScopedArtifactCredentials, uploadEncryptedHandoff, uploadEncryptedReceipt } from "../src/cloud/aws-artifact-broker-client.js";
import { artifactObjectKey, handoffObjectKey, questionApprovalObjectKey, receiptObjectKey } from "../src/cloud/candidate-vault.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const otherCandidateId = "00000000-0000-4000-8000-000000000002";
const runId = "00000000-0000-4000-8000-000000000003";
const sourceRunId = "00000000-0000-4000-8000-000000000008";
const leaseToken = "00000000-0000-4000-8000-000000000005";
const subjectId = "subject-1";
const nowEpoch = 1795737600;
const secret = Buffer.alloc(32, 7);
const config = { dataRoleArn: "arn:aws:iam::123456789012:role/openapply-artifact-data",
  artifactBucket: "openapply-private-test", kmsKeyArn:
    "arn:aws:kms:us-east-1:123456789012:key/00000000-0000-4000-8000-000000000004" };
const receiptId = "00000000-0000-4000-8000-000000000006";
const profileArtifactId = "00000000-0000-4000-8000-000000000007";
const job = { provider: "greenhouse", employerId: "employer", requisitionId: "role" };
const digest = "a".repeat(64);
const encryptedReceipt = Buffer.from(JSON.stringify({ version: 1, candidateId,
  artifactId: receiptId, wrappedKey: Buffer.from("wrapped").toString("base64"),
  nonce: Buffer.alloc(12).toString("base64"), tag: Buffer.alloc(16).toString("base64"),
  ciphertext: Buffer.from("ciphertext").toString("base64") }));

function fixture() {
  const admission = { hasCurrentConsent: vi.fn(async () => true),
    hasArtifactGrantEligibility: vi.fn(async (_candidateId: string, _runId: string,
      _leaseToken: string, _checkedEpoch: number) => true),
    hasReceiptUploadEligibility: vi.fn(async (_candidateId: string, _runId: string,
      _leaseToken: string, _artifactId: string, _checkedEpoch: number) => true),
    hasHandoffUploadEligibility: vi.fn(async (_candidateId: string, _runId: string,
      _leaseToken: string, _checkedEpoch: number) => true),
    loadIdentity: vi.fn(async () => ({ subjectId, job, consentVersion: 1 })),
    loadProfileArtifactId: vi.fn(async () => profileArtifactId),
    loadReviewedHandoffSource: vi.fn(async () => sourceRunId) };
  const billing = { loadEntitlements: vi.fn(async () => [{ kind: "free-grant", subjectId,
    grantId: "beta", approvedBy: "admin", startsAt: "2026-11-25T00:00:00.000Z",
    endsAt: "2026-12-01T00:00:00.000Z", revokedAt: null }]) };
  const grantFence = { reserve: vi.fn(async () => {}) };
  const handoffs = { readReviewedRetryPointer: vi.fn(async () => ({
    artifactId: receiptId, sha256: digest })) };
  const reviewedTask = { loadPointer: vi.fn(async () => ({
    sourceRunId, artifactId: receiptId, sha256: digest })) };
  const send = vi.fn(async (command: AssumeRoleCommand) => {
    expect(command).toBeInstanceOf(AssumeRoleCommand);
    return { Credentials: { AccessKeyId: "ASIATEST", SecretAccessKey: "secret",
      SessionToken: "session", Expiration: new Date((nowEpoch + 900) * 1000) } };
  });
  return { admission, billing, grantFence, handoffs, reviewedTask,
    clock: vi.fn(() => nowEpoch),
    sts: { send } as unknown as Pick<STSClient, "send">, send };
}

describe("candidate-scoped artifact credentials", () => {
  it("mints a bounded per-run capability and rejects tampering and expiry", () => {
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    expect(verifyArtifactRunCapability(token, secret, nowEpoch)).toMatchObject({ candidateId, runId });
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "Q" : "A"}`;
    expect(tampered).not.toBe(token);
    expect(() => verifyArtifactRunCapability(tampered, secret, nowEpoch)).toThrow();
    expect(() => verifyArtifactRunCapability(token, secret, nowEpoch + 1800)).toThrow();
    expect(() => mintArtifactRunCapability(otherCandidateId, runId, Buffer.alloc(16), nowEpoch)).toThrow();
  });

  it("issues only the run's reviewed profile object and KMS decrypt context after durable checks", async () => {
    const ports = fixture();
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    const grant = await issueCandidateArtifactCredentials(token, leaseToken, secret, nowEpoch, config, ports);
    expect(grant).toMatchObject({ candidateId, runId, leaseToken, accessKeyId: "ASIATEST" });
    expect(ports.admission.hasArtifactGrantEligibility).toHaveBeenCalledWith(candidateId, runId, leaseToken, nowEpoch);
    expect(ports.billing.loadEntitlements).toHaveBeenCalledWith(subjectId);
    expect(ports.grantFence.reserve).toHaveBeenCalledWith(candidateId, runId,
      leaseToken, nowEpoch);
    const command = ports.send.mock.calls[0]?.[0] as AssumeRoleCommand;
    expect(command.input.DurationSeconds).toBe(900);
    const policy = JSON.parse(command.input.Policy!);
    expect(policy.Statement[0].Resource).toEqual([
      `arn:aws:s3:::openapply-private-test/${artifactObjectKey(candidateId, profileArtifactId)}`]);
    expect(policy.Statement[0].Action).toEqual(["s3:GetObject"]);
    expect(policy.Statement[1].Condition.StringEquals["kms:EncryptionContext:candidateId"]).toBe(candidateId);
    expect(policy.Statement[1].Condition.StringEquals["kms:EncryptionContext:artifactId"])
      .toBe(profileArtifactId);
    expect(policy.Statement[1].Condition.Null["kms:EncryptionContext:purpose"]).toBe("true");
    const approvalArn = `arn:aws:s3:::openapply-private-test/${questionApprovalObjectKey(
      candidateId, receiptId)}`;
    expect(policy.Statement[0].Resource).not.toContain(approvalArn);
    expect(policy.Statement[0].Resource).not.toContain(
      `arn:aws:s3:::openapply-private-test/${artifactObjectKey(candidateId, receiptId)}`);
    expect(policy.Statement[0].Resource).not.toContain(
      `arn:aws:s3:::openapply-private-test/${artifactObjectKey(otherCandidateId, profileArtifactId)}`);
    expect(policy.Statement[1].Action).not.toContain("kms:Encrypt");
    expect(policy.Statement[2].Action).toEqual(["kms:GenerateDataKey"]);
    expect(JSON.stringify(policy)).not.toContain("s3:PutObject");
    expect(JSON.stringify(policy)).not.toContain("s3:DeleteObject");
  });

  it("does not call STS after consent or payment is revoked", async () => {
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    const withdrawn = fixture();
    withdrawn.admission.hasArtifactGrantEligibility.mockResolvedValueOnce(false);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret, nowEpoch, config, withdrawn)).rejects.toThrow();
    expect(withdrawn.send).not.toHaveBeenCalled();
    const unpaid = fixture();
    unpaid.billing.loadEntitlements.mockResolvedValueOnce([] as never);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret, nowEpoch, config, unpaid)).rejects.toThrow();
    expect(unpaid.send).not.toHaveBeenCalled();
    const racing = fixture();
    racing.admission.hasArtifactGrantEligibility.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret, nowEpoch, config, racing)).rejects.toThrow();
    expect(racing.send).not.toHaveBeenCalled();
    const tombstoned = fixture();
    tombstoned.grantFence.reserve.mockRejectedValueOnce(new Error("tombstoned"));
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret,
      nowEpoch, config, tombstoned)).rejects.toThrow("tombstoned");
    expect(tombstoned.send).not.toHaveBeenCalled();
  });

  it("does not issue STS credentials if the lease expires during billing latency", async () => {
    const ports = fixture();
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    ports.clock.mockReturnValue(nowEpoch + 121);
    ports.admission.hasArtifactGrantEligibility.mockImplementation(async (_candidate, _run,
      _lease, checkedEpoch) => checkedEpoch < nowEpoch + 120);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret,
      nowEpoch, config, ports)).rejects.toThrow("Task artifact access unavailable");
    expect(ports.admission.hasArtifactGrantEligibility).toHaveBeenLastCalledWith(
      candidateId, runId, leaseToken, nowEpoch + 121);
    expect(ports.grantFence.reserve).not.toHaveBeenCalled();
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("fails closed if the trusted run input changes before STS issuance", async () => {
    const ports = fixture();
    ports.admission.loadProfileArtifactId.mockResolvedValueOnce(profileArtifactId)
      .mockResolvedValueOnce(receiptId);
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret,
      nowEpoch, config, ports)).rejects.toThrow("Task artifact input changed");
    expect(ports.grantFence.reserve).not.toHaveBeenCalled();
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("grants one verified handoff pointer for its exact run, never a handoff wildcard", async () => {
    const ports = fixture();
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    await issueCandidateArtifactCredentials(token, leaseToken, secret, nowEpoch,
      config, ports, { sourceRunId, artifactId: receiptId, sha256: digest });
    expect(ports.handoffs.readReviewedRetryPointer).toHaveBeenCalledWith(candidateId,
      sourceRunId, runId);
    const command = ports.send.mock.calls[0]?.[0] as AssumeRoleCommand;
    const policy = JSON.parse(command.input.Policy!);
    expect(policy.Statement[0].Resource).toEqual([
      `arn:aws:s3:::openapply-private-test/${artifactObjectKey(candidateId, profileArtifactId)}`,
      `arn:aws:s3:::openapply-private-test/${handoffObjectKey(candidateId, sourceRunId, receiptId)}`,
    ]);
    expect(policy.Statement[1].Condition.StringEquals["kms:EncryptionContext:artifactId"])
      .toEqual([profileArtifactId, receiptId]);
    expect(JSON.stringify(policy)).not.toContain("handoffs/*");
    const wrong = fixture();
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret,
      nowEpoch, config, wrong, { sourceRunId, artifactId: profileArtifactId, sha256: digest }))
      .rejects.toThrow("Reviewed retry task unavailable");
    expect(wrong.send).not.toHaveBeenCalled();
    const unlinked = fixture();
    unlinked.admission.loadReviewedHandoffSource.mockResolvedValueOnce(undefined as never);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret,
      nowEpoch, config, unlinked, { sourceRunId, artifactId: receiptId, sha256: digest }))
      .rejects.toThrow("Handoff run binding unavailable");
    expect(unlinked.send).not.toHaveBeenCalled();
    const previewTask = fixture();
    previewTask.reviewedTask.loadPointer.mockResolvedValueOnce(null as never);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret,
      nowEpoch, config, previewTask, { sourceRunId, artifactId: receiptId, sha256: digest }))
      .rejects.toThrow("Reviewed retry task unavailable");
    expect(previewTask.send).not.toHaveBeenCalled();
    const changed = fixture();
    changed.handoffs.readReviewedRetryPointer.mockResolvedValueOnce({ artifactId: receiptId,
      sha256: digest }).mockResolvedValueOnce(undefined as never);
    await expect(issueCandidateArtifactCredentials(token, leaseToken, secret,
      nowEpoch, config, changed, { sourceRunId, artifactId: receiptId, sha256: digest }))
      .rejects.toThrow("Handoff pointer unavailable");
    expect(changed.send).not.toHaveBeenCalled();
  });

  it("rejects unsafe configuration before STS", () => {
    expect(() => candidateArtifactSessionPolicy(candidateId, runId,
      profileArtifactId, { ...config, artifactBucket: "../other" })).toThrow();
    expect(() => candidateArtifactSessionPolicy(candidateId, runId,
      profileArtifactId, { ...config, kmsKeyArn: "*" })).toThrow();
  });

  it("accepts only a broker grant bound to the exact queued candidate and run", async () => {
    const grant = { candidateId, runId, leaseToken, accessKeyId: "ASIATEST0000",
      secretAccessKey: "secretsecret", sessionToken: "sessiontoken",
      expiresAt: new Date((nowEpoch + 900) * 1000).toISOString() };
    const send = vi.fn(async (command: InvokeCommand) => {
      expect(command).toBeInstanceOf(InvokeCommand);
      expect(command.input.InvocationType).toBe("RequestResponse");
      expect(JSON.parse(new TextDecoder().decode(command.input.Payload as Uint8Array)))
        .toEqual({ kind: "credentials", capability: "capability", leaseToken });
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(grant)) };
    });
    const lambda = { send } as unknown as Pick<LambdaClient, "send">;
    const arn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-artifact-broker";
    expect(await requestScopedArtifactCredentials(lambda, arn, "capability",
      { candidateId, runId, leaseToken }, new Date(nowEpoch * 1000))).toEqual(grant);
    await expect(requestScopedArtifactCredentials(lambda, arn, "capability",
      { candidateId: otherCandidateId, runId, leaseToken }, new Date(nowEpoch * 1000))).rejects.toThrow();
    await expect(requestScopedArtifactCredentials(lambda, arn, "capability",
      { candidateId, runId, leaseToken: otherCandidateId }, new Date(nowEpoch * 1000))).rejects.toThrow();
  });

  it("requests an exact handoff pointer instead of silently using the profile-only grant", async () => {
    const grant = { candidateId, runId, leaseToken, accessKeyId: "ASIATEST0000",
      secretAccessKey: "secretsecret", sessionToken: "sessiontoken",
      expiresAt: new Date((nowEpoch + 900) * 1000).toISOString() };
    const send = vi.fn(async (command: InvokeCommand) => {
      const payload = JSON.parse(new TextDecoder().decode(command.input.Payload as Uint8Array));
      expect(payload).toEqual({ kind: "credentials", capability: "capability", leaseToken,
        handoffPointer: { sourceRunId, artifactId: receiptId, sha256: digest } });
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(grant)) };
    });
    const lambda = { send } as unknown as Pick<LambdaClient, "send">;
    const arn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-artifact-broker";
    await requestScopedArtifactCredentials(lambda, arn, "capability",
      { candidateId, runId, leaseToken }, new Date(nowEpoch * 1000),
      { sourceRunId, artifactId: receiptId, sha256: digest });
    expect(send).toHaveBeenCalledOnce();
  });

  it("broker writes only the reserved receipt once and never hands S3 Put to worker", async () => {
    const ports = fixture();
    const stored = new Map<string, Buffer>();
    const receipts = { putCreateOnly: vi.fn(async (key: string, bytes: Uint8Array) => {
      if (stored.has(key)) throw new Error("PreconditionFailed");
      stored.set(key, Buffer.from(bytes));
    }) };
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    const input = [token, leaseToken, receiptId, encryptedReceipt,
      secret, nowEpoch, config] as const;
    expect(await storeEncryptedReceipt(...input, { ...ports, receipts }))
      .toEqual({ candidateId, runId, artifactId: receiptId });
    const key = receiptObjectKey(candidateId, runId, receiptId);
    expect(stored.get(key)).toEqual(encryptedReceipt);
    await expect(storeEncryptedReceipt(...input, { ...ports, receipts }))
      .rejects.toThrow("PreconditionFailed");
    expect(stored.get(key)).toEqual(encryptedReceipt);
    expect(ports.send).not.toHaveBeenCalled();
  });

  it("rejects missing intent, wrong receipt ID, revoked access, and deletion before write", async () => {
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    const receipts = { putCreateOnly: vi.fn(async () => {}) };
    const noIntent = fixture();
    noIntent.admission.hasReceiptUploadEligibility.mockResolvedValue(false);
    await expect(storeEncryptedReceipt(token, leaseToken, receiptId, encryptedReceipt,
      secret, nowEpoch, config, { ...noIntent, receipts })).rejects.toThrow();
    const unpaid = fixture();
    unpaid.billing.loadEntitlements.mockResolvedValue([] as never);
    await expect(storeEncryptedReceipt(token, leaseToken, receiptId, encryptedReceipt,
      secret, nowEpoch, config, { ...unpaid, receipts })).rejects.toThrow();
    const deleted = fixture();
    deleted.grantFence.reserve.mockRejectedValue(new Error("tombstoned"));
    await expect(storeEncryptedReceipt(token, leaseToken, receiptId, encryptedReceipt,
      secret, nowEpoch, config, { ...deleted, receipts })).rejects.toThrow();
    await expect(storeEncryptedReceipt(token, leaseToken, otherCandidateId, encryptedReceipt,
      secret, nowEpoch, config, { ...fixture(), receipts })).rejects.toThrow();
    expect(receipts.putCreateOnly).not.toHaveBeenCalled();
  });

  it("rejects receipt upload when its lease expires during billing latency", async () => {
    const ports = fixture();
    const receipts = { putCreateOnly: vi.fn(async () => {}) };
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    ports.clock.mockReturnValue(nowEpoch + 121);
    ports.admission.hasReceiptUploadEligibility.mockImplementation(async (_candidate,
      _run, _lease, _receipt, checkedEpoch) => checkedEpoch < nowEpoch + 120);
    await expect(storeEncryptedReceipt(token, leaseToken, receiptId, encryptedReceipt,
      secret, nowEpoch, config, { ...ports, receipts }))
      .rejects.toThrow("Receipt upload unavailable");
    expect(ports.admission.hasReceiptUploadEligibility).toHaveBeenLastCalledWith(
      candidateId, runId, leaseToken, receiptId, nowEpoch + 121);
    expect(ports.grantFence.reserve).not.toHaveBeenCalled();
    expect(receipts.putCreateOnly).not.toHaveBeenCalled();
  });

  it("client accepts only exact broker receipt acknowledgment", async () => {
    const arn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-artifact-broker";
    const send = vi.fn(async (command: InvokeCommand) => {
      const payload = JSON.parse(new TextDecoder().decode(command.input.Payload as Uint8Array));
      expect(payload).toMatchObject({ kind: "receipt-upload", capability: "capability",
        leaseToken, artifactId: receiptId });
      expect(Buffer.from(payload.bodyBase64, "base64")).toEqual(encryptedReceipt);
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({ candidateId,
        runId, artifactId: receiptId })) };
    });
    const lambda = { send } as unknown as Pick<LambdaClient, "send">;
    await uploadEncryptedReceipt(lambda, arn, "capability",
      { candidateId, runId, leaseToken, artifactId: receiptId }, encryptedReceipt);
    await expect(uploadEncryptedReceipt(lambda, arn, "capability",
      { candidateId: otherCandidateId, runId, leaseToken, artifactId: receiptId },
      encryptedReceipt)).rejects.toThrow();
  });

  it("stores an encrypted handoff only before submit intent and for the exact lease", async () => {
    const ports = fixture();
    const handoffs = { putCreateOnly: vi.fn(async () => {}) };
    const dispatch = { markHandoffPointer: vi.fn(async () => {}) };
    const token = mintArtifactRunCapability(candidateId, runId, secret, nowEpoch);
    await storeEncryptedHandoff(token, leaseToken, receiptId, digest, encryptedReceipt,
      secret, nowEpoch, config, { ...ports, handoffs, dispatch });
    expect(handoffs.putCreateOnly).toHaveBeenCalledWith(
      handoffObjectKey(candidateId, runId, receiptId), encryptedReceipt);
    expect(dispatch.markHandoffPointer).toHaveBeenCalledWith(candidateId, runId,
      leaseToken, job, 1, receiptId, digest, nowEpoch);
    const blocked = fixture();
    blocked.admission.hasHandoffUploadEligibility.mockResolvedValue(false);
    await expect(storeEncryptedHandoff(token, leaseToken, receiptId, digest,
      encryptedReceipt, secret, nowEpoch, config, { ...blocked, handoffs, dispatch }))
      .rejects.toThrow("Handoff upload unavailable");
    expect(handoffs.putCreateOnly).toHaveBeenCalledTimes(1);
    const interrupted = fixture();
    const failedWrite = { putCreateOnly: vi.fn(async () => { throw new Error("S3 unavailable"); }) };
    await expect(storeEncryptedHandoff(token, leaseToken, receiptId, digest,
      encryptedReceipt, secret, nowEpoch, config,
      { ...interrupted, handoffs: failedWrite, dispatch })).rejects.toThrow("S3 unavailable");
    expect(dispatch.markHandoffPointer).toHaveBeenCalledTimes(1);
  });

  it("client rejects a broker handoff acknowledgment for another run", async () => {
    const arn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-artifact-broker";
    const send = vi.fn(async (command: InvokeCommand) => {
      const payload = JSON.parse(new TextDecoder().decode(command.input.Payload as Uint8Array));
      expect(payload).toMatchObject({ kind: "handoff-upload", leaseToken,
        artifactId: receiptId, sha256: digest });
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({ candidateId,
        runId, artifactId: receiptId })) };
    });
    const lambda = { send } as unknown as Pick<LambdaClient, "send">;
    await uploadEncryptedHandoff(lambda, arn, "capability",
      { candidateId, runId, leaseToken, artifactId: receiptId, sha256: digest }, encryptedReceipt);
    await expect(uploadEncryptedHandoff(lambda, arn, "capability",
      { candidateId, runId: otherCandidateId, leaseToken, artifactId: receiptId,
        sha256: digest }, encryptedReceipt)).rejects.toThrow();
  });
});

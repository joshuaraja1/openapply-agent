import { createHash } from "node:crypto";
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import type { CandidateVault } from "../src/cloud/candidate-vault.js";
import { DynamoQuestionApprovalStore } from "../src/hosted/aws-question-approval-store.js";
import type { StoredQuestionApproval } from "../src/hosted/question-approval.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const promptId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const answer = Buffer.from("Yes, with authorization", "utf8");
const record: StoredQuestionApproval = { candidateId, subjectId: "user-1", runId, promptId,
  jobKey: `JOB#${"a".repeat(64)}`, formFingerprint: "b".repeat(64),
  questionFingerprint: "c".repeat(64),
  answerSha256: createHash("sha256").update(answer).digest("hex"),
  consentVersion: 1, leaseToken, useScope: "this-run-only", version: 1,
  createdAtEpoch: 1_800_000_000 };
const pk = `CANDIDATE#${candidateId}`;
const sk = `QUESTION_APPROVAL#${runId}#${promptId}`;

function fixture(send: (command: GetCommand | PutCommand | DeleteCommand | TransactWriteCommand | UpdateCommand) => Promise<unknown>,
  nowEpoch: () => number = () => record.createdAtEpoch + 1) {
  const putQuestionApproval = vi.fn(async (_candidateId: string, _artifactId: string, _bytes: Uint8Array) => {});
  const deleteQuestionApproval = vi.fn(async (_candidateId: string, _artifactId: string) => {});
  const access = { kind: "subscription" as const, subjectId: record.subjectId,
    subscriptionId: "sub_test", status: "active" as const,
    startsAt: new Date((record.createdAtEpoch - 3600) * 1000).toISOString(),
    endsAt: new Date((record.createdAtEpoch + 86400) * 1000).toISOString(),
    settledInvoiceId: "in_test",
    paidThrough: new Date((record.createdAtEpoch + 86400) * 1000).toISOString() };
  const paidRows = { loadStablePaidRows: vi.fn(async () => ({
    revision: "00000000-0000-4000-8000-000000000011",
    rows: [{ pk: `SUBJECT#${record.subjectId}`, sk: "ENTITLEMENT#subscription#sub_test",
      record: access }],
  })) };
  const store = new DynamoQuestionApprovalStore({ send } as unknown as
    Pick<DynamoDBDocumentClient, "send">, "ledger", { putQuestionApproval, deleteQuestionApproval } as unknown as
    Pick<CandidateVault, "putQuestionApproval" | "deleteQuestionApproval">,
    paidRows, "entitlements", nowEpoch);
  return { store, paidRows, put: putQuestionApproval, deleteArtifact: deleteQuestionApproval };
}

function conditionalFailure(at = 9): Error {
  return Object.assign(new Error("condition"), { name: "TransactionCanceledException",
    CancellationReasons: Array.from({ length: 10 }, (_, index) => ({
      Code: index === at ? "ConditionalCheckFailed" : "None",
    })) });
}

describe("Dynamo question approval store", () => {
  it("writes encrypted answer first, then atomically fences run, prompt, consent, and deletion", async () => {
    let item: Record<string, unknown> | undefined;
    let attempt: Record<string, unknown> | undefined;
    let encryptedInput: Buffer | undefined;
    const { store, put } = fixture(async command => {
      if (command instanceof PutCommand) attempt = command.input.Item as Record<string, unknown>;
      if (command instanceof TransactWriteCommand) {
        const tx = command.input.TransactItems!;
        expect(tx.map(part => part.ConditionCheck?.Key?.sk ?? part.Delete?.Key?.sk
          ?? part.Put?.Item?.sk)).toEqual([
          "DELETED", `RUN#${runId}`, `CONSENT#${runId}`,
          `DISPATCH#${runId}`, record.jobKey,
          `QUESTION_PROMPT#${runId}#${promptId}`,
          `QUESTION_APPROVAL_ATTEMPT#${runId}#${promptId}`,
          "ENTITLEMENT#subscription#sub_test", "ACCESS_STATE", sk,
        ]);
        expect(tx[1]?.ConditionCheck?.ConditionExpression).toContain("jobKey=:job");
        expect(tx[2]?.ConditionCheck?.ConditionExpression).toContain("#state=:granted");
        expect(tx[3]?.ConditionCheck?.ConditionExpression).toContain("handoffLeaseToken=:owner");
        expect(tx[3]?.ConditionCheck?.ConditionExpression).toContain("handoffStatus=:status");
        expect(tx[3]?.ConditionCheck?.ConditionExpression).toContain("attribute_not_exists(reviewedRetryRunId)");
        expect(tx[4]?.ConditionCheck?.ConditionExpression).toContain("attribute_not_exists(pk)");
        expect(tx[5]?.ConditionCheck?.ConditionExpression).toContain("expiresAtEpoch>:now");
        expect(tx[6]?.Delete?.ConditionExpression).toContain("expiresAtEpoch>:now");
        expect(tx[7]?.ConditionCheck?.TableName).toBe("entitlements");
        expect(tx[8]?.ConditionCheck?.ConditionExpression).toBe("revision=:revision");
        item = tx[9]?.Put?.Item as Record<string, unknown>;
        expect(item?.answer).toBeUndefined();
        expect(item?.answerSha256).toBe(record.answerSha256);
        expect(item?.state).toBe("active");
        expect(item?.pk).toBe(pk);
      }
      return {};
    });
    put.mockImplementation(async (_candidate, _artifact, bytes) => { encryptedInput = Buffer.from(bytes); });
    expect(await store.createApproval(record, answer)).toBe("created");
    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0]?.[0]).toBe(candidateId);
    expect(encryptedInput).toEqual(answer);
    expect(item?.answerArtifactId).toMatch(/^[0-9a-f-]{36}$/);
    expect(attempt?.artifactId).toBe(item?.answerArtifactId);
    expect(attempt?.state).toBe("pending");
    expect(attempt?.expiresAtEpoch).toBe(record.createdAtEpoch + 1 + 900);
  });

  it("retains an ambiguous write attempt and later purges only its orphan object", async () => {
    let now = record.createdAtEpoch + 1;
    let pending: Record<string, unknown> | undefined;
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof PutCommand) { pending = command.input.Item as Record<string, unknown>; return {}; }
      if (command instanceof TransactWriteCommand) throw new Error("network timeout");
      if (command instanceof GetCommand) {
        if (command.input.Key?.sk?.toString().startsWith("QUESTION_APPROVAL_ATTEMPT#")) {
          return { Item: pending };
        }
        return {};
      }
      if (command instanceof UpdateCommand) {
        expect(command.input.ConditionExpression).toContain("expiresAtEpoch<=:now");
        pending = { ...pending, state: "reconciling" };
      }
      return {};
    }, () => now);
    await expect(store.createApproval(record, answer)).rejects.toThrow("network timeout");
    expect(deleteArtifact).not.toHaveBeenCalled();
    expect(await store.reconcileApprovalArtifact(candidateId, runId, promptId)).toBe("pending");
    now += 901;
    expect(await store.reconcileApprovalArtifact(candidateId, runId, promptId)).toBe("purged");
    expect(deleteArtifact).toHaveBeenCalledWith(candidateId, pending?.artifactId);
    expect(await store.reconcileApprovalArtifact(candidateId, runId, promptId)).toBe("purged");
    expect(deleteArtifact).toHaveBeenCalledTimes(2);
  });

  it("recovers when encrypted storage reports an ambiguous failure", async () => {
    let now = record.createdAtEpoch + 1;
    let pending: Record<string, unknown> | undefined;
    const { store, put, deleteArtifact } = fixture(async command => {
      if (command instanceof PutCommand) { pending = command.input.Item as Record<string, unknown>; }
      if (command instanceof GetCommand) {
        return command.input.Key?.sk?.toString().startsWith("QUESTION_APPROVAL_ATTEMPT#")
          ? { Item: pending } : {};
      }
      if (command instanceof UpdateCommand) pending = { ...pending, state: "reconciling" };
      return {};
    }, () => now);
    put.mockRejectedValueOnce(new Error("S3 response lost"));
    await expect(store.createApproval(record, answer)).rejects.toThrow("S3 response lost");
    expect(deleteArtifact).not.toHaveBeenCalled();
    expect(pending?.artifactId).toMatch(/^[0-9a-f-]{36}$/);
    now += 1000;
    expect(await store.reconcileApprovalArtifact(candidateId, runId, promptId)).toBe("purged");
    expect(deleteArtifact).toHaveBeenCalledWith(candidateId, pending?.artifactId);
  });

  it("preserves an object still referenced by a committed exact approval", async () => {
    const artifactId = "00000000-0000-4000-8000-000000000010";
    const pending = { pk, sk: `QUESTION_APPROVAL_ATTEMPT#${runId}#${promptId}`,
      candidateId, runId, promptId, artifactId, state: "reconciling",
      expiresAtEpoch: record.createdAtEpoch + 900 };
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof GetCommand) {
        return command.input.Key?.sk === pending.sk ? { Item: pending }
          : { Item: { pk, sk, ...record, state: "active", answerArtifactId: artifactId } };
      }
      return {};
    }, () => pending.expiresAtEpoch + 1);
    expect(await store.reconcileApprovalArtifact(candidateId, runId, promptId)).toBe("preserved");
    expect(deleteArtifact).not.toHaveBeenCalled();
  });

  it("purges an orphan after a revoke-first tombstone wins the race", async () => {
    const artifactId = "00000000-0000-4000-8000-000000000010";
    const pending = { pk, sk: `QUESTION_APPROVAL_ATTEMPT#${runId}#${promptId}`,
      candidateId, runId, promptId, artifactId, state: "reconciling",
      expiresAtEpoch: record.createdAtEpoch + 900 };
    const tombstone = { pk, sk, candidateId, runId, promptId,
      state: "revoked", version: 1 };
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof GetCommand) {
        return { Item: command.input.Key?.sk === pending.sk ? pending : tombstone };
      }
      return {};
    }, () => pending.expiresAtEpoch + 1);
    expect(await store.reconcileApprovalArtifact(candidateId, runId, promptId)).toBe("purged");
    expect(deleteArtifact).toHaveBeenCalledWith(candidateId, artifactId);
  });

  it("fails closed on a mismatched attempt identity without purging an object", async () => {
    const pending = { pk, sk: `QUESTION_APPROVAL_ATTEMPT#${runId}#${promptId}`,
      candidateId: "00000000-0000-4000-8000-000000000099", runId, promptId,
      artifactId: "00000000-0000-4000-8000-000000000010", state: "pending",
      expiresAtEpoch: record.createdAtEpoch + 900 };
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof GetCommand) return { Item: pending };
      return {};
    }, () => pending.expiresAtEpoch + 1);
    await expect(store.reconcileApprovalArtifact(candidateId, runId, promptId))
      .rejects.toThrow("identity mismatch");
    expect(deleteArtifact).not.toHaveBeenCalled();
  });

  it("purges a losing object and treats only an identical active approval as a retry", async () => {
    let artifactId = "";
    const { store, put, deleteArtifact } = fixture(async command => {
      if (command instanceof TransactWriteCommand) throw conditionalFailure();
      if (command instanceof GetCommand) return { Item: { pk, sk, ...record,
        createdAtEpoch: record.createdAtEpoch - 10, state: "active", version: 1,
        answerArtifactId: "00000000-0000-4000-8000-000000000010" } };
      return {};
    });
    put.mockImplementation(async (_candidateId, id) => { artifactId = id; });
    expect(await store.createApproval(record, answer)).toBe("identical");
    expect(deleteArtifact).toHaveBeenCalledWith(candidateId, artifactId);
  });

  it("rejects a conflicting or revoked existing answer and does not leak plaintext", async () => {
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof TransactWriteCommand) throw conditionalFailure();
      if (command instanceof GetCommand) return { Item: { pk, sk, ...record,
        answerSha256: "d".repeat(64), state: "active", answerArtifactId: promptId } };
      return {};
    });
    expect(await store.createApproval(record, answer)).toBe("conflict");
    expect(deleteArtifact).toHaveBeenCalledOnce();
    const rejected = fixture(async command => {
      if (command instanceof TransactWriteCommand) throw conditionalFailure();
      if (command instanceof GetCommand) return { Item: { pk, sk, ...record,
        state: "revoked", version: 2, answerArtifactId: promptId } };
      return {};
    });
    expect(await rejected.store.createApproval(record, answer)).toBe("conflict");
  });

  it.each([
    ["deleted job seeker", 0], ["changed run", 1], ["revoked consent", 2],
    ["handoff changed", 3], ["existing submit intent", 4],
    ["expired or changed prompt", 5], ["revoked paid row", 7],
    ["paid revision changed", 8],
  ] as const)("fails closed for %s even when an identical old approval exists", async (_name, failedAt) => {
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof TransactWriteCommand) throw conditionalFailure(failedAt);
      if (command instanceof GetCommand) return { Item: { pk, sk, ...record,
        state: "active", answerArtifactId: promptId } };
      return {};
    });
    await expect(store.createApproval(record, answer)).rejects.toThrow("Question approval unavailable");
    expect(deleteArtifact).toHaveBeenCalledOnce();
  });

  it("uses a fresh transaction clock after a slow encrypted write and rejects an expired prompt", async () => {
    let now = record.createdAtEpoch;
    const { store, put, deleteArtifact } = fixture(async command => {
      if (command instanceof TransactWriteCommand) {
        const promptCheck = command.input.TransactItems?.[5]?.ConditionCheck;
        expect(promptCheck?.ExpressionAttributeValues?.[":now"]).toBe(record.createdAtEpoch + 3600);
        throw conditionalFailure(5);
      }
      return {};
    }, () => now);
    put.mockImplementation(async () => { now = record.createdAtEpoch + 3600; });
    await expect(store.createApproval(record, answer)).rejects.toThrow("Question approval unavailable");
    expect(deleteArtifact).toHaveBeenCalledOnce();
  });


  it("purges a staged encrypted answer if paid access disappeared before transaction", async () => {
    const { store, paidRows, deleteArtifact } = fixture(async () => ({}));
    paidRows.loadStablePaidRows.mockResolvedValueOnce(null as never);
    await expect(store.createApproval(record, answer)).rejects.toThrow("Current paid access unavailable");
    expect(deleteArtifact).toHaveBeenCalledOnce();
  });

  it("tombstones and purges the encrypted answer, including on revoke retry", async () => {
    const row = { pk, sk, ...record, state: "revoked", version: 2,
      answerArtifactId: "00000000-0000-4000-8000-000000000010" };
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof UpdateCommand) {
        expect(command.input.ConditionExpression).toContain("#state=:active");
        return { Attributes: row };
      }
      return {};
    });
    expect(await store.revokeApproval(candidateId, runId, promptId)).toBe(true);
    expect(deleteArtifact).toHaveBeenCalledWith(candidateId, row.answerArtifactId);
    const retry = fixture(async command => {
      if (command instanceof UpdateCommand) throw Object.assign(new Error(), {
        name: "ConditionalCheckFailedException" });
      if (command instanceof GetCommand) return { Item: row };
      return {};
    });
    expect(await retry.store.revokeApproval(candidateId, runId, promptId)).toBe(true);
    expect(retry.deleteArtifact).toHaveBeenCalledWith(candidateId, row.answerArtifactId);
  });

  it("creates a tombstone before an in-flight create can commit", async () => {
    const tombstone = { pk, sk, candidateId, runId, promptId, state: "revoked", version: 1 };
    const { store, deleteArtifact } = fixture(async command => {
      if (command instanceof UpdateCommand) {
        expect(command.input.ConditionExpression).toContain("attribute_not_exists(pk)");
        expect(command.input.UpdateExpression).toContain("if_not_exists(#version,:zero)");
        return { Attributes: tombstone };
      }
      if (command instanceof TransactWriteCommand) throw conditionalFailure();
      if (command instanceof GetCommand) return { Item: tombstone };
      return {};
    });
    expect(await store.revokeApproval(candidateId, runId, promptId)).toBe(true);
    expect(deleteArtifact).not.toHaveBeenCalled();
    expect(await store.createApproval(record, answer)).toBe("conflict");
  });

  it("rejects bytes that do not match the approved digest before any storage call", async () => {
    const { store, put } = fixture(async () => ({}));
    await expect(store.createApproval(record, Buffer.from("different"))).rejects.toThrow("answer mismatch");
    expect(put).not.toHaveBeenCalled();
  });
});

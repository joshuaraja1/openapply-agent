import { createHash } from "node:crypto";
import { GetCommand, TransactWriteCommand, UpdateCommand,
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
const record: StoredQuestionApproval = { candidateId, runId, promptId,
  jobKey: `JOB#${"a".repeat(64)}`, formFingerprint: "b".repeat(64),
  questionFingerprint: "c".repeat(64),
  answerSha256: createHash("sha256").update(answer).digest("hex"),
  consentVersion: 1, leaseToken, useScope: "this-run-only", version: 1,
  createdAtEpoch: 1_800_000_000 };
const pk = `CANDIDATE#${candidateId}`;
const sk = `QUESTION_APPROVAL#${runId}#${promptId}`;

function fixture(send: (command: GetCommand | TransactWriteCommand | UpdateCommand) => Promise<unknown>,
  nowEpoch: () => number = () => record.createdAtEpoch + 1) {
  const put = vi.fn(async (_candidateId: string, _artifactId: string, _bytes: Uint8Array) => {});
  const deleteArtifact = vi.fn(async (_candidateId: string, _artifactId: string) => {});
  const store = new DynamoQuestionApprovalStore({ send } as unknown as
    Pick<DynamoDBDocumentClient, "send">, "ledger", { put, deleteArtifact } as unknown as
    Pick<CandidateVault, "put" | "deleteArtifact">, nowEpoch);
  return { store, put, deleteArtifact };
}

function conditionalFailure(at = 5): Error {
  return Object.assign(new Error("condition"), { name: "TransactionCanceledException",
    CancellationReasons: Array.from({ length: 6 }, (_, index) => ({
      Code: index === at ? "ConditionalCheckFailed" : "None",
    })) });
}

describe("Dynamo question approval store", () => {
  it("writes encrypted answer first, then atomically fences run, prompt, consent, and deletion", async () => {
    let item: Record<string, unknown> | undefined;
    let encryptedInput: Buffer | undefined;
    const { store, put } = fixture(async command => {
      if (command instanceof TransactWriteCommand) {
        const tx = command.input.TransactItems!;
        expect(tx.map(part => part.ConditionCheck?.Key?.sk ?? part.Put?.Item?.sk)).toEqual([
          "DELETED", `RUN#${runId}`, `CONSENT#${runId}`,
          "LEASE", `QUESTION_PROMPT#${runId}#${promptId}`, sk,
        ]);
        expect(tx[1]?.ConditionCheck?.ConditionExpression).toContain("jobKey=:job");
        expect(tx[2]?.ConditionCheck?.ConditionExpression).toContain("#state=:granted");
        expect(tx[3]?.ConditionCheck?.ConditionExpression).toContain("expiresAt>:now");
        expect(tx[4]?.ConditionCheck?.ConditionExpression).toContain("expiresAtEpoch>:now");
        item = tx[5]?.Put?.Item as Record<string, unknown>;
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
    ["lost or expired lease", 3], ["expired or changed prompt", 4],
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
        const promptCheck = command.input.TransactItems?.[4]?.ConditionCheck;
        expect(promptCheck?.ExpressionAttributeValues?.[":now"]).toBe(record.createdAtEpoch + 3600);
        throw conditionalFailure(4);
      }
      return {};
    }, () => now);
    put.mockImplementation(async () => { now = record.createdAtEpoch + 3600; });
    await expect(store.createApproval(record, answer)).rejects.toThrow("Question approval unavailable");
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

import { describe, expect, it, vi } from "vitest";
import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { DynamoRealSubmissionPermit } from "../src/cloud/real-submission-permit.js";

const candidateId = "19c886c7-3d13-4a16-92fa-7c84d862a9de";
const runId = "9d24cb92-32e1-4e84-9420-ef436f42abf8";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "109" };
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
const now = 1_800_000_000;
const row = { pk: `CANDIDATE#${candidateId}`, sk: `REAL_SUBMISSION_PERMIT#${runId}`,
  candidateId, runId, state: "approved", jobKey: officialJobKey(job), consentVersion: 1,
  taskDefinitionArn: taskArn, approvedBy: "operator@example.com",
  approvedAtEpoch: now - 60, expiresAtEpoch: now + 300 };

function store(item: unknown = row, deleted = false) {
  const db = { send: vi.fn(async (command: GetCommand) => {
    const key = command.input.Key as { sk: string };
    return { Item: key.sk === "DELETED" ? (deleted ? { pk: row.pk, sk: "DELETED" } : undefined)
      : item };
  }) } as unknown as Pick<DynamoDBDocumentClient, "send">;
  return new DynamoRealSubmissionPermit(db, "openapply-staging-run-ledger",
    ["operator@example.com"]);
}

describe("one-run real submission permit", () => {
  it("accepts only the exact reviewed task, job, candidate, and current version", async () => {
    const permits = store();
    expect(await permits.allows(candidateId, runId, job, 1, taskArn, now)).toBe(true);
    expect(await permits.allows(candidateId, runId, { ...job, requisitionId: "110" },
      1, taskArn, now)).toBe(false);
    expect(await permits.allows(candidateId, runId, job, 2, taskArn, now)).toBe(false);
    expect(await permits.allows(candidateId, runId, job, 1, taskArn.replace(":7", ":8"),
      now)).toBe(false);
    expect(await permits.allows(candidateId, runId, job, 1, taskArn, now + 300)).toBe(false);
    expect(await store(row, true).allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
  });

  it("fails closed for malformed, stale, or another candidate's approval", async () => {
    expect(await store({ ...row, candidateId: "ec5a592a-a5ea-409f-b21b-0064558c72bb" })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store({ ...row, approvedAtEpoch: now - 90_000 })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store({ ...row, extra: "unexpected" })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store({ ...row, approvedBy: "unapproved@example.com" })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
  });
});

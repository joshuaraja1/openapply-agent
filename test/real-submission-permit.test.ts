import { describe, expect, it, vi } from "vitest";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { DynamoRealSubmissionPermit, officialLeadReviewFingerprint }
  from "../src/cloud/real-submission-permit.js";

const candidateId = "19c886c7-3d13-4a16-92fa-7c84d862a9de";
const runId = "9d24cb92-32e1-4e84-9420-ef436f42abf8";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "109" };
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
const now = 1_800_000_000;
const reviewer = "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh";
const leadId = "b6256e13-cafa-4a38-bae7-58cc6dbb38de";
const reviewedPostingUrl = "https://boards.greenhouse.io/acme/jobs/109";
const reviewedVerifiedAtEpoch = (now - 30) * 1000;
const lead = { status: "open", jobKey: officialJobKey(job), canonicalUrl: reviewedPostingUrl,
  sourceKey: `SOURCE#${"a".repeat(64)}`, verifiedAtEpoch: reviewedVerifiedAtEpoch,
  expiresAt: now + 600, provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true",
    title: "Engineer", company: "Acme", location: "Remote",
    descriptionText: "Build services", sourcePublishedAt: null } };
const reviewedLeadFingerprint = officialLeadReviewFingerprint(lead);
const row = { pk: `CANDIDATE#${candidateId}`, sk: `REAL_SUBMISSION_PERMIT#${runId}`,
  candidateId, runId, state: "approved", jobKey: officialJobKey(job), leadId,
  reviewedPostingUrl, reviewedLeadFingerprint, consentVersion: 1,
  taskDefinitionArn: taskArn, approvedBy: reviewer,
  approvedAtEpoch: now - 60, expiresAtEpoch: now + 300 };

function store(item: unknown = row, deleted = false, currentPostingUrl = reviewedPostingUrl,
  currentVerifiedAtEpoch = reviewedVerifiedAtEpoch,
  currentTitle = lead.provenance.title, embeddedApplicationUrl?: string) {
  const db = { send: vi.fn(async (command: GetCommand) => {
    const key = command.input.Key as { sk: string };
    return { Item: key.sk === "DELETED" ? (deleted ? { pk: row.pk, sk: "DELETED" } : undefined)
      : key.sk === "VERIFIED" ? { ...lead, canonicalUrl: currentPostingUrl,
        embeddedApplicationUrl, verifiedAtEpoch: currentVerifiedAtEpoch,
        provenance: { ...lead.provenance, title: currentTitle } } : item };
  }) } as unknown as Pick<DynamoDBDocumentClient, "send">;
  return new DynamoRealSubmissionPermit(db, "openapply-staging-run-ledger",
    [reviewer]);
}

describe("one-run real submission permit", () => {
  it("binds reviewed content and embedded destination but ignores refresh time", () => {
    expect(officialLeadReviewFingerprint({ ...lead, verifiedAtEpoch: reviewedVerifiedAtEpoch + 1,
      expiresAt: now + 900 })).toBe(reviewedLeadFingerprint);
    expect(officialLeadReviewFingerprint({ ...lead, provenance: {
      ...lead.provenance, descriptionText: "Different requirements" } })).not.toBe(reviewedLeadFingerprint);
    expect(officialLeadReviewFingerprint({ ...lead,
      embeddedApplicationUrl: "https://careers.acme.example/jobs/109" })).not.toBe(reviewedLeadFingerprint);
  });
  it("accepts only the exact reviewed task, job, candidate, and current version", async () => {
    const permits = store();
    expect(await permits.allows(candidateId, runId, job, 1, taskArn, now)).toBe(true);
    expect(await permits.readApproved(candidateId, runId, job, 1, taskArn, now))
      .toMatchObject({ reviewedPostingUrl, reviewedLeadFingerprint,
        taskDefinitionArn: taskArn, approvedBy: reviewer,
        sourceKey: lead.sourceKey, provenance: lead.provenance,
        verifiedAtEpoch: lead.verifiedAtEpoch });
    expect(await permits.allows(candidateId, runId, { ...job, requisitionId: "110" },
      1, taskArn, now)).toBe(false);
    expect(await permits.allows(candidateId, runId, job, 2, taskArn, now)).toBe(false);
    expect(await permits.allows(candidateId, runId, job, 1, taskArn.replace(":7", ":8"),
      now)).toBe(false);
    expect(await permits.allows(candidateId, runId, job, 1, taskArn, now + 300)).toBe(false);
    expect(await store(row, true).allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store(row, false, "https://boards.greenhouse.io/acme/jobs/110")
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store(row, false, reviewedPostingUrl, reviewedVerifiedAtEpoch + 1)
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(true);
    expect(await store(row, false, reviewedPostingUrl, reviewedVerifiedAtEpoch + 1, "New title")
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store(row, false, reviewedPostingUrl, reviewedVerifiedAtEpoch,
      lead.provenance.title, "https://careers.acme.com/jobs/109")
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
  });

  it("fails closed for malformed, stale, or another candidate's approval", async () => {
    expect(await store({ ...row, candidateId: "ec5a592a-a5ea-409f-b21b-0064558c72bb" })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store({ ...row, approvedAtEpoch: now - 90_000 })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store({ ...row, expiresAtEpoch: now + 901 })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store({ ...row, extra: "unexpected" })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    const { reviewedLeadFingerprint: _omitted, ...missingReviewFence } = row;
    expect(await store(missingReviewFence).allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
    expect(await store({ ...row, approvedBy: "arn:aws:iam::123456789012:user/unapproved" })
      .allows(candidateId, runId, job, 1, taskArn, now)).toBe(false);
  });

  it("issues a single short-lived permit only through atomic consent, dispatch, and no-intent fences", async () => {
    const send = vi.fn(async (_command: TransactWriteCommand) => ({}));
    const permits = new DynamoRealSubmissionPermit(
      { send } as unknown as Pick<DynamoDBDocumentClient, "send">,
      "openapply-staging-run-ledger", [reviewer]);
    await permits.issue({ candidateId, runId, job, leadId, reviewedPostingUrl,
      reviewedVerifiedAtEpoch, reviewedLeadFingerprint, consentVersion: 1,
      reviewedTaskArn: taskArn, approvedBy: reviewer, nowEpoch: now,
      lifetimeSeconds: 600 });
    const command = send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(command).toBeInstanceOf(TransactWriteCommand);
    const items = command.input.TransactItems ?? [];
    expect(items).toHaveLength(8);
    expect(items[0]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: "DELETED" });
    expect(items[1]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: `RUN#${runId}` });
    expect(items[1]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({ ":lead": leadId });
    expect(items[2]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: `CONSENT#${runId}` });
    expect(items[3]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: `DISPATCH#${runId}` });
    expect(items[4]?.ConditionCheck?.Key).toEqual({ pk: `LEAD#${leadId}`, sk: "VERIFIED" });
    expect(items[4]?.ConditionCheck?.ConditionExpression)
      .toContain("attribute_not_exists(embeddedApplicationUrl)");
    expect(items[4]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":url": reviewedPostingUrl, ":verified": reviewedVerifiedAtEpoch,
    });
    expect(items[5]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: `TASK#${runId}` });
    expect(items[6]?.ConditionCheck?.Key).toEqual({ pk: row.pk, sk: officialJobKey(job) });
    expect(items[7]?.Put?.Item).toMatchObject({ approvedBy: reviewer,
      leadId, reviewedPostingUrl, reviewedLeadFingerprint,
      expiresAtEpoch: now + 600, taskDefinitionArn: taskArn });
    expect(items[7]?.Put?.ConditionExpression).toBe(
      "attribute_not_exists(pk) OR expiresAtEpoch<=:now");
    await expect(permits.issue({ candidateId, runId, job, leadId, reviewedPostingUrl,
      reviewedVerifiedAtEpoch, reviewedLeadFingerprint, consentVersion: 1,
      reviewedTaskArn: taskArn, approvedBy: reviewer, nowEpoch: now,
      lifetimeSeconds: 901 })).rejects.toThrow("unavailable");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

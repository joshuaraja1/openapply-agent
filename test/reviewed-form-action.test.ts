import { chmod, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { parseReviewActionArgs } from "../src/cloud/review-form-action-cli.js";
import { DynamoReviewedFormAction, exactClassicGreenhousePost }
  from "../src/cloud/reviewed-form-action.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const receiptArtifactId = "00000000-0000-4000-8000-000000000005";
const nowEpoch = 1_800_000_000;
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
const reviewer = "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh";
const job = { provider: "greenhouse" as const, employerId: "acme", requisitionId: "123456" };
const jobKey = officialJobKey(job);
const pk = `CANDIDATE#${candidateId}`;
const canonicalUrl = "https://boards.greenhouse.io/acme/jobs/123456";
const postUrl = `${canonicalUrl}/apply`;
const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", status: "open", leadId,
  jobKey, canonicalUrl, sourceKey: `SOURCE#${"a".repeat(64)}`, expiresAt: nowEpoch + 600,
  verifiedAtEpoch: nowEpoch - 60,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true",
    title: "Engineer", company: "Acme", location: "Remote",
    descriptionText: "Build services", sourcePublishedAt: null } };
const reviewedLeadFingerprint = officialLeadReviewFingerprint(lead);
const input = { candidateId, runId, leaseToken, postUrl, reviewedTaskArn: taskArn,
  approvedBy: reviewer };

function fixture() {
  const rows = new Map<string, Record<string, unknown>>();
  const put = (row: Record<string, unknown>) => rows.set(`${row.pk}|${row.sk}`, row);
  put({ pk, sk: `RUN#${runId}`, candidateId, runId, subjectId: "user-1",
    consentVersion: 1, leadId, jobKey, job });
  put({ pk, sk: `TASK#${runId}`, candidateId, runId, state: "started",
    realSubmission: true, taskDefinitionArn: taskArn });
  put({ pk, sk: `DISPATCH#${runId}`, candidateId, runId, state: "launched" });
  put({ pk, sk: `CONSENT#${runId}`, runId, version: 1, state: "granted" });
  put({ pk, sk: "LEASE", ownerToken: leaseToken, runId, expiresAt: nowEpoch + 120 });
  put({ pk, sk: `REAL_SUBMISSION_PERMIT#${runId}`, candidateId, runId, state: "approved",
    jobKey, leadId, reviewedPostingUrl: canonicalUrl, reviewedLeadFingerprint,
    consentVersion: 1, taskDefinitionArn: taskArn, approvedBy: reviewer,
    approvedAtEpoch: nowEpoch - 60, expiresAtEpoch: nowEpoch + 600 });
  put(lead);
  let onTransaction: (() => void) | undefined;
  const send = vi.fn(async (command: unknown) => {
    if (command instanceof GetCommand) {
      expect(command.input.ConsistentRead).toBe(true);
      const key = command.input.Key as { pk: string; sk: string };
      return { Item: rows.get(`${key.pk}|${key.sk}`) };
    }
    if (command instanceof TransactWriteCommand) {
      onTransaction?.();
      const dispatch = rows.get(`${pk}|DISPATCH#${runId}`);
      if (dispatch?.state !== "launched") throw new Error("TransactionCanceledException");
      if (rows.has(`${pk}|${jobKey}`)) throw new Error("TransactionCanceledException");
      return {};
    }
    throw new Error("Unexpected command");
  });
  const writer = new DynamoReviewedFormAction(
    { send } as unknown as Pick<DynamoDBDocumentClient, "send">,
    "openapply-staging-run-ledger", [reviewer], () => nowEpoch * 1000);
  const patch = (rowPk: string, sk: string, values: Record<string, unknown>) => {
    const current = rows.get(`${rowPk}|${sk}`);
    if (!current) throw new Error("Fixture row missing");
    put({ ...current, ...values });
  };
  return { writer, rows, put, patch, send,
    onTransaction: (callback: () => void) => { onTransaction = callback; } };
}

describe("operator-reviewed form action", () => {
  it("accepts only a literal exact classic Greenhouse POST URL", () => {
    expect(exactClassicGreenhousePost(postUrl, "acme", "123456")).toBe(true);
    for (const altered of [postUrl + "?tracking=1", postUrl.replace("io/", "io.evil/"),
      postUrl.replace("/acme/", "/%61cme/"), postUrl.replace("/jobs/", "//jobs/"),
      postUrl.replace("123456", "123457"), postUrl.replace("https:", "http:")]) {
      expect(exactClassicGreenhousePost(altered, "acme", "123456")).toBe(false);
    }
  });

  it("dry-runs without writes; atomically creates a short-lived exact-run row", async () => {
    const f = fixture();
    await expect(f.writer.review(input)).resolves.toBe("dry-run");
    expect(f.send.mock.calls.some(([command]) => command instanceof TransactWriteCommand))
      .toBe(false);
    await expect(f.writer.review(input, true)).resolves.toBe("issued");
    const tx = f.send.mock.calls.find(([command]) => command instanceof TransactWriteCommand)
      ?.[0] as TransactWriteCommand;
    const items = tx.input.TransactItems ?? [];
    expect(items).toHaveLength(10);
    expect(items[0]?.ConditionCheck?.Key).toEqual({ pk, sk: "DELETED" });
    expect(items[1]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":job": jobKey, ":jobObject": job, ":lead": leadId,
    });
    expect(items[3]?.ConditionCheck?.Key).toEqual({ pk, sk: `DISPATCH#${runId}` });
    expect(items[3]?.ConditionCheck?.ConditionExpression)
      .toContain("#state=:launched");
    expect(items[5]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":owner": leaseToken, ":now": nowEpoch,
    });
    expect(items[7]?.ConditionCheck?.ConditionExpression)
      .toContain("attribute_not_exists(embeddedApplicationUrl)");
    expect(items[8]?.ConditionCheck).toMatchObject({ Key: { pk, sk: jobKey },
      ConditionExpression: "attribute_not_exists(pk)" });
    expect(items[9]?.Put?.ConditionExpression).toBe("attribute_not_exists(pk)");
    expect(items[9]?.Put?.Item).toEqual({ pk, sk: `REVIEWED_FORM_ACTION#${runId}`,
      state: "reviewed", candidateId, runId, ownerToken: leaseToken, jobKey, leadId,
      postUrl, reviewedLeadFingerprint, consentVersion: 1, taskDefinitionArn: taskArn,
      approvedBy: reviewer, reviewedAtEpoch: nowEpoch, expiresAtEpoch: nowEpoch + 120 });
  });

  it.each([
    ["revoked consent", pk, `CONSENT#${runId}`, { state: "revoked" }],
    ["lost lease", pk, "LEASE", { ownerToken: receiptArtifactId }],
    ["expired lease", pk, "LEASE", { expiresAt: nowEpoch }],
    ["unreviewed task", pk, `TASK#${runId}`, { realSubmission: false }],
    ["dispatch needs reconciliation", pk, `DISPATCH#${runId}`,
      { state: "needs_reconciliation" }],
    ["changed permit job", pk, `REAL_SUBMISSION_PERMIT#${runId}`,
      { jobKey: `JOB#${"f".repeat(64)}` }],
    ["expired permit", pk, `REAL_SUBMISSION_PERMIT#${runId}`,
      { expiresAtEpoch: nowEpoch }],
    ["changed lead", `LEAD#${leadId}`, "VERIFIED", { provenance: {
      ...lead.provenance, title: "Other role" } }],
    ["embedded lead", `LEAD#${leadId}`, "VERIFIED",
      { embeddedApplicationUrl: "https://careers.acme.test/apply" }],
  ])("rejects %s before writing", async (_name, rowPk, sk, change) => {
    const f = fixture();
    f.patch(rowPk as string, sk as string, change as Record<string, unknown>);
    await expect(f.writer.review(input, true)).rejects.toThrow();
    expect(f.send.mock.calls.some(([command]) => command instanceof TransactWriteCommand))
      .toBe(false);
  });

  it("rejects any existing job row before write, including another run's intent", async () => {
    const f = fixture();
    f.put({ pk, sk: jobKey, state: "submit_intent", runId: receiptArtifactId,
      ownerToken: leaseToken, consentVersion: 1, receiptArtifactId });
    await expect(f.writer.review(input, true)).rejects.toThrow("no Submit intent");
    expect(f.send.mock.calls.some(([command]) => command instanceof TransactWriteCommand))
      .toBe(false);
  });

  it("requires a configured reviewer and rejects deletion and another job", async () => {
    const f = fixture();
    await expect(f.writer.review({ ...input, approvedBy:
      "arn:aws:iam::123456789012:user/other" }, true)).rejects.toThrow();
    await expect(f.writer.review({ ...input, postUrl: postUrl.replace("123456", "654321") },
      true)).rejects.toThrow();
    f.put({ pk, sk: "DELETED" });
    await expect(f.writer.review(input, true)).rejects.toThrow();
    expect(f.send.mock.calls.some(([command]) => command instanceof TransactWriteCommand))
      .toBe(false);
  });

  it("cancels the write if dispatch enters reconciliation after preflight", async () => {
    const f = fixture();
    f.onTransaction(() => f.patch(pk, `DISPATCH#${runId}`,
      { state: "needs_reconciliation" }));
    await expect(f.writer.review(input, true)).rejects.toThrow("TransactionCanceledException");
    const tx = f.send.mock.calls.find(([command]) => command instanceof TransactWriteCommand)
      ?.[0] as TransactWriteCommand;
    expect(tx.input.TransactItems?.[3]?.ConditionCheck).toMatchObject({
      Key: { pk, sk: `DISPATCH#${runId}` },
      ExpressionAttributeValues: { ":candidate": candidateId, ":run": runId,
        ":launched": "launched" },
    });
  });

  it("cancels the action if Submit intent appears after preflight", async () => {
    const f = fixture();
    f.onTransaction(() => f.put({ pk, sk: jobKey, state: "submit_intent",
      runId, ownerToken: leaseToken, consentVersion: 1, receiptArtifactId }));
    await expect(f.writer.review(input, true)).rejects.toThrow("TransactionCanceledException");
    const tx = f.send.mock.calls.find(([command]) => command instanceof TransactWriteCommand)
      ?.[0] as TransactWriteCommand;
    expect(tx.input.TransactItems?.[8]?.ConditionCheck?.ConditionExpression)
      .toBe("attribute_not_exists(pk)");
  });
});

describe("review file", () => {
  it("requires a private regular file with exact reviewed fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openapply-form-review-"));
    const file = join(dir, "review.json");
    await writeFile(file, JSON.stringify({ candidateId, runId, leaseToken,
      reviewedPostUrl: postUrl, reviewedTaskArn: taskArn }), { mode: 0o600 });
    expect(await parseReviewActionArgs(["--input-file", file])).toMatchObject({
      candidateId, runId, commit: false });
    expect(await parseReviewActionArgs(["--input-file", file, "--commit"]))
      .toMatchObject({ commit: true });
    await chmod(file, 0o644);
    await expect(parseReviewActionArgs(["--input-file", file])).rejects.toThrow("private");
    await chmod(file, 0o600);
    const link = join(dir, "link.json");
    await symlink(file, link);
    await expect(parseReviewActionArgs(["--input-file", link])).rejects.toThrow("private");
  });
});

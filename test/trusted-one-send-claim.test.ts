import { describe, expect, it, vi } from "vitest";
import { GetCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { DynamoTrustedOneSendClaim } from "../src/cloud/trusted-one-send-claim.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leadId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const receiptArtifactId = "00000000-0000-4000-8000-000000000005";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const taskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
const reviewer = "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh";
const postUrl = "https://boards.greenhouse.io/acme/jobs/123456/apply";
const now = 1_800_000_000;
const entitlement = { kind: "semester" as const, subjectId: "user-1",
  checkoutSessionId: "cs_fixture", paymentIntentId: "pi_fixture",
  startsAt: "2020-01-01T00:00:00Z",
  endsAt: "2099-01-01T00:00:00Z", revokedAt: null };
const lead = { status: "open", leadId, job, jobKey: officialJobKey(job),
  canonicalUrl: "https://boards.greenhouse.io/acme/jobs/123456",
  sourceKey: `SOURCE#${"a".repeat(64)}`, verifiedAtEpoch: now * 1000 - 60_000,
  expiresAt: now + 300, provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true",
    title: "Engineer", company: "Acme", location: "Remote",
    descriptionText: "Build services", sourcePublishedAt: null } };
const binding = { candidateId, runId, subjectId: "user-1", leaseToken,
  receiptArtifactId, leadId,
  job, postUrl, reviewedLeadFingerprint: officialLeadReviewFingerprint(lead),
  leadVerifiedAtEpoch: lead.verifiedAtEpoch, consentVersion: 1, taskDefinitionArn,
  permitApprovedBy: reviewer, formActionApprovedBy: reviewer,
  permitReviewedPostingUrl: lead.canonicalUrl, permitApprovedAtEpoch: now - 60,
  formActionReviewedAtEpoch: now - 30,
  entitlement: { pk: "SUBJECT#user-1", sk: "ENTITLEMENT#semester#cs_fixture",
    record: entitlement }, entitlementRevision: "00000000-0000-4000-8000-000000000006" };

function canceled() {
  const error = new Error("Claim exists") as Error & {
    CancellationReasons: { Code: string }[] };
  error.name = "TransactionCanceledException";
  error.CancellationReasons = [{ Code: "ConditionalCheckFailed" }];
  return error;
}

function fixture(currentLead: unknown = lead, taskChanged = false, dispatchChanged = false) {
  let claimed = false;
  let storedEntitlement: unknown = entitlement;
  let storedRevision = binding.entitlementRevision;
  const commands: unknown[] = [];
  const send = vi.fn(async (command: unknown) => {
    commands.push(command);
    if (command instanceof GetCommand) return { Item: currentLead };
    if (!(command instanceof TransactWriteCommand)) throw new Error("Unexpected command");
    const entitlementCheck = command.input.TransactItems?.find(item =>
      item.ConditionCheck?.TableName === "entitlement-table")?.ConditionCheck;
    if (JSON.stringify(entitlementCheck?.ExpressionAttributeValues?.[":approvedRecord"])
      !== JSON.stringify(storedEntitlement)) throw canceled();
    const stateCheck = command.input.TransactItems?.find(item =>
      item.ConditionCheck?.Key?.sk === "ACCESS_STATE")?.ConditionCheck;
    if (stateCheck?.ExpressionAttributeValues?.[":revision"] !== storedRevision) throw canceled();
    if (taskChanged || dispatchChanged) throw canceled();
    if (claimed) throw canceled();
    claimed = true;
    return {};
  });
  const claim = new DynamoTrustedOneSendClaim(
    { send } as unknown as Pick<DynamoDBDocumentClient, "send">,
    "run-ledger", "entitlement-table",
    () => now * 1000);
  return { claim, commands, send, claimed: () => claimed,
    revokeEntitlement: () => { storedEntitlement = { ...entitlement,
      revokedAt: "2026-11-29T00:00:00Z" }; storedRevision = "00000000-0000-4000-8000-000000000007"; },
    replaceAnotherEntitlement: () => { storedRevision = "00000000-0000-4000-8000-000000000008"; } };
}

describe("trusted durable employer send claim", () => {
  it("claims at most one send across concurrent callers and never resets after a retry", async () => {
    const f = fixture();
    expect((await Promise.all(Array.from({ length: 100 }, () =>
      f.claim.claimOneSend(binding)))).filter(Boolean)).toHaveLength(1);
    expect(await f.claim.claimOneSend(binding)).toBe(false);
    expect(f.claimed()).toBe(true);
    const writes = f.commands.filter(command => command instanceof TransactWriteCommand);
    expect(writes).toHaveLength(101);
    for (const write of writes) {
      const claim = (write as TransactWriteCommand).input.TransactItems?.at(-1)?.Put;
      expect(claim?.Item).toMatchObject({ pk: `CANDIDATE#${candidateId}`,
        sk: `EMPLOYER_SEND#${runId}`, candidateId, runId,
        jobKey: officialJobKey(job), receiptArtifactId, leaseToken });
      expect(claim?.ConditionExpression).toBe("attribute_not_exists(pk)");
      expect(claim?.Item).not.toHaveProperty("expiresAt");
    }
  });

  it("atomically checks the exact run, consent, lease, permit, reviewed action, lead, and intent", async () => {
    const f = fixture();
    expect(await f.claim.claimOneSend(binding)).toBe(true);
    const transaction = f.commands.find(command => command instanceof TransactWriteCommand) as TransactWriteCommand | undefined;
    expect(transaction).toBeDefined();
    const checks = transaction!.input.TransactItems?.slice(0, -1) ?? [];
    expect(checks.map(item => item.ConditionCheck?.Key)).toEqual([
      { pk: `CANDIDATE#${candidateId}`, sk: "DELETED" },
      { pk: `CANDIDATE#${candidateId}`, sk: `RUN#${runId}` },
      { pk: `CANDIDATE#${candidateId}`, sk: `TASK#${runId}` },
      { pk: `CANDIDATE#${candidateId}`, sk: `DISPATCH#${runId}` },
      { pk: `CANDIDATE#${candidateId}`, sk: `CONSENT#${runId}` },
      { pk: `CANDIDATE#${candidateId}`, sk: "LEASE" },
      { pk: `CANDIDATE#${candidateId}`, sk: `REAL_SUBMISSION_PERMIT#${runId}` },
      { pk: `CANDIDATE#${candidateId}`, sk: `REVIEWED_FORM_ACTION#${runId}` },
      { pk: `LEAD#${leadId}`, sk: "VERIFIED" },
      { pk: `CANDIDATE#${candidateId}`, sk: officialJobKey(job) },
      { pk: "SUBJECT#user-1", sk: "ENTITLEMENT#semester#cs_fixture" },
      { pk: "SUBJECT#user-1", sk: "ACCESS_STATE" },
    ]);
    const expressions = checks.map(item => item.ConditionCheck?.ConditionExpression ?? "").join(" ");
    for (const field of ["consentVersion", "ownerToken", "receiptArtifactId",
      "reviewedLeadFingerprint", "postUrl", "taskDefinitionArn", "provenance",
      "attribute_not_exists(embeddedApplicationUrl)", "expiresAtEpoch>:now"]) {
      expect(expressions).toContain(field);
    }
    expect(checks[2]?.ConditionCheck?.ConditionExpression).toContain("realSubmission=:real");
    expect(checks[2]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":real": true, ":task": taskDefinitionArn, ":started": "started" });
    expect(checks[3]?.ConditionCheck?.ConditionExpression)
      .toContain("#state=:launched");
    expect(checks[3]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":candidate": candidateId, ":run": runId, ":launched": "launched" });
    expect(checks[6]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":canonical": lead.canonicalUrl, ":approvedAt": now - 60,
      ":maxExpiry": now + 840 });
    expect(checks[7]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":reviewedAt": now - 30, ":maxExpiry": now + 870 });
    expect(checks[9]?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({
      ":artifact": receiptArtifactId, ":owner": leaseToken, ":run": runId });
    expect(checks[10]?.ConditionCheck?.TableName).toBe("entitlement-table");
    expect(checks[10]?.ConditionCheck?.ConditionExpression)
      .toBe("attribute_exists(pk) AND #record = :approvedRecord");
    expect(checks[10]?.ConditionCheck?.ExpressionAttributeNames)
      .toEqual({ "#record": "record" });
    expect(checks[10]?.ConditionCheck?.ExpressionAttributeValues)
      .toMatchObject({ ":approvedRecord": entitlement });
    expect(checks[11]?.ConditionCheck?.ExpressionAttributeValues)
      .toMatchObject({ ":revision": binding.entitlementRevision });
  });

  it("rejects a changed or embedded lead before any claim", async () => {
    for (const changed of [null, { ...lead, provenance: { ...lead.provenance,
      title: "Different job" } }, { ...lead,
        embeddedApplicationUrl: "https://careers.acme.com/jobs/123456" },
      { ...lead, job: { ...job, requisitionId: "654321" } },
      { ...lead, verifiedAtEpoch: lead.verifiedAtEpoch + 1 }]) {
      const f = fixture(changed);
      expect(await f.claim.claimOneSend(binding)).toBe(false);
      expect(f.commands.some(command => command instanceof TransactWriteCommand)).toBe(false);
    }
  });

  it("rejects a changed reviewed posting URL or invalid review timing before claiming", async () => {
    const f = fixture();
    const wrongUrl = { ...binding,
      permitReviewedPostingUrl: "https://boards.greenhouse.io/acme/jobs/654321" };
    const futurePermit = { ...binding, permitApprovedAtEpoch: now + 1 };
    expect(await f.claim.claimOneSend(wrongUrl)).toBe(false);
    expect(await f.claim.claimOneSend(futurePermit)).toBe(false);
    expect(await f.claim.claimOneSend({ ...binding,
      formActionReviewedAtEpoch: now - 61 })).toBe(false);
    expect(f.commands.some(command => command instanceof TransactWriteCommand)).toBe(false);
  });

  it("rejects a different host, job, or malformed binding before a write", async () => {
    const f = fixture();
    await expect(f.claim.claimOneSend({ ...binding,
      postUrl: "https://boards.greenhouse.io.evil.test/acme/jobs/123456/apply" }))
      .rejects.toThrow();
    await expect(f.claim.claimOneSend({ ...binding,
      job: { ...job, provider: "ashby" } })).rejects.toThrow();
    await expect(f.claim.claimOneSend({ ...binding,
      postUrl: "https://boards.greenhouse.io/acme/jobs/654321/apply" })).rejects.toThrow();
    await expect(f.claim.claimOneSend({ ...binding,
      postUrl: "https://boards.greenhouse.io//acme/jobs/123456/apply" })).rejects.toThrow();
    const badLease = { ...binding, leaseToken: "bad" };
    await expect(f.claim.claimOneSend(badLease)).rejects.toThrow();
    expect(f.commands.some(command => command instanceof TransactWriteCommand)).toBe(false);
  });

  it("propagates non-conditional Dynamo failures", async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async () => ({ Item: lead }));
    f.send.mockImplementationOnce(async () => { throw new Error("Dynamo unavailable"); });
    await expect(f.claim.claimOneSend(binding)).rejects.toThrow("Dynamo unavailable");
  });

  it("returns no send authorization when any transactional fence fails", async () => {
    const f = fixture();
    f.send.mockImplementationOnce(async () => ({ Item: lead }));
    f.send.mockImplementationOnce(async () => { throw canceled(); });
    expect(await f.claim.claimOneSend(binding)).toBe(false);
  });

  it("rejects a billing revocation committed after preflight but before claim", async () => {
    const f = fixture();
    f.revokeEntitlement();
    expect(await f.claim.claimOneSend(binding)).toBe(false);
    expect(f.claimed()).toBe(false);
    expect(f.commands.some(command => command instanceof TransactWriteCommand)).toBe(true);
  });

  it("rejects a different paid entitlement replacement after preflight", async () => {
    const f = fixture();
    f.replaceAnotherEntitlement();
    expect(await f.claim.claimOneSend(binding)).toBe(false);
    expect(f.claimed()).toBe(false);
  });

  it("does not authorize real sending from an unfenced free grant", async () => {
    const f = fixture();
    const free = { kind: "free-grant" as const, subjectId: "user-1",
      grantId: "beta", approvedBy: "staging", startsAt: "2020-01-01T00:00:00Z",
      endsAt: "2099-01-01T00:00:00Z", revokedAt: null };
    expect(await f.claim.claimOneSend({ ...binding,
      entitlement: { pk: "SUBJECT#user-1", sk: "ENTITLEMENT#free-grant#beta",
        record: free } })).toBe(false);
    expect(f.commands.some(command => command instanceof TransactWriteCommand)).toBe(false);
  });

  it("rejects a borrowed or expired entitlement before a claim transaction", async () => {
    const f = fixture();
    expect(await f.claim.claimOneSend({ ...binding,
      entitlement: { ...binding.entitlement, pk: "SUBJECT#someone-else" } })).toBe(false);
    expect(await f.claim.claimOneSend({ ...binding,
      entitlement: { ...binding.entitlement, record: { ...entitlement,
        endsAt: "2020-01-02T00:00:00Z" } } })).toBe(false);
    expect(f.commands.some(command => command instanceof TransactWriteCommand)).toBe(false);
  });

  it("rejects a task changed after preflight but before the atomic claim", async () => {
    const f = fixture(lead, true);
    expect(await f.claim.claimOneSend(binding)).toBe(false);
    const transaction = f.commands.find(command => command instanceof TransactWriteCommand) as TransactWriteCommand;
    expect(transaction.input.TransactItems?.[2]?.ConditionCheck?.Key)
      .toEqual({ pk: `CANDIDATE#${candidateId}`, sk: `TASK#${runId}` });
    expect(f.claimed()).toBe(false);
  });

  it("rejects a dispatch moved to reconciliation after preflight", async () => {
    const f = fixture(lead, false, true);
    expect(await f.claim.claimOneSend(binding)).toBe(false);
    const transaction = f.commands.find(command => command instanceof TransactWriteCommand) as TransactWriteCommand;
    expect(transaction.input.TransactItems?.[3]?.ConditionCheck).toMatchObject({
      Key: { pk: `CANDIDATE#${candidateId}`, sk: `DISPATCH#${runId}` },
      ConditionExpression: "candidateId=:candidate AND runId=:run AND #state=:launched",
      ExpressionAttributeValues: { ":launched": "launched" },
    });
    expect(f.claimed()).toBe(false);
  });
});

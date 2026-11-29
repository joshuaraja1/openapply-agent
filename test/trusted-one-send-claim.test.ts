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
const formArtifactId = "00000000-0000-4000-8000-000000000007";
const formSha = "b".repeat(64);
const formFingerprint = "c".repeat(64);
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const taskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7";
const taskInstanceArn = "arn:aws:ecs:us-east-1:123456789012:task/browser-cluster/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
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
  receiptArtifactId, approvedFormArtifactId: formArtifactId,
  approvedFormSha256: formSha, leadId,
  job, postUrl, reviewedLeadFingerprint: officialLeadReviewFingerprint(lead),
  leadVerifiedAtEpoch: lead.verifiedAtEpoch, consentVersion: 1, taskDefinitionArn,
  taskArn: taskInstanceArn,
  permitApprovedBy: reviewer, formActionApprovedBy: reviewer,
  permitReviewedPostingUrl: lead.canonicalUrl, permitApprovedAtEpoch: now - 60,
  formActionReviewedAtEpoch: now - 30,
  entitlement: { pk: "SUBJECT#user-1", sk: "ENTITLEMENT#semester#cs_fixture",
    record: entitlement }, entitlementRevision: "00000000-0000-4000-8000-000000000006" };
const manifest = { pk: `CANDIDATE#${candidateId}`,
  sk: `APPROVED_FORM_MANIFEST#${runId}`, version: 1, artifactId: formArtifactId,
  sha256: formSha, candidateId, runId, subjectId: "user-1", jobKey: officialJobKey(job),
  leadId, receiptArtifactId, leaseToken, consentVersion: 1, postUrl,
  profileArtifactId: "00000000-0000-4000-8000-000000000008",
  profileSha256: "d".repeat(64), formFingerprint, approvedQuestions: [],
  entitlementRevision: binding.entitlementRevision,
  entitlementKey: binding.entitlement.sk, createdAtEpoch: now - 20 };

function canceled() {
  const error = new Error("Claim exists") as Error & {
    CancellationReasons: { Code: string }[] };
  error.name = "TransactionCanceledException";
  error.CancellationReasons = [{ Code: "ConditionalCheckFailed" }];
  return error;
}

function fixture(currentLead: unknown = lead, taskChanged = false, dispatchChanged = false) {
  let claimed = false;
  let currentManifest: Record<string, unknown> | undefined = { ...manifest };
  let currentPointer: Record<string, unknown> | undefined;
  let currentProvider: Record<string, unknown> | undefined;
  let transactionError: Error | undefined;
  let beforeTransaction: (() => void) | undefined;
  let clockNow = now;
  let clockAfterProviderRead: number | undefined;
  let storedEntitlement: unknown = entitlement;
  let storedRevision = binding.entitlementRevision;
  const commands: unknown[] = [];
  const send = vi.fn(async (command: unknown) => {
    commands.push(command);
    if (command instanceof GetCommand) {
      const key = command.input.Key as { pk: string; sk: string };
      if (key.pk === `LEAD#${leadId}`) return { Item: currentLead };
      if (key.sk === `APPROVED_FORM_MANIFEST#${runId}`) return { Item: currentManifest };
      if (key.sk === `PROVIDER_INPUTS_CURRENT#${runId}`) return { Item: currentPointer };
      if (key.sk.startsWith(`PROVIDER_INPUTS#${runId}#`)) {
        if (clockAfterProviderRead !== undefined) clockNow = clockAfterProviderRead;
        return { Item: currentProvider };
      }
      throw new Error("Unexpected strong read");
    }
    if (!(command instanceof TransactWriteCommand)) throw new Error("Unexpected command");
    beforeTransaction?.();
    if (transactionError) throw transactionError;
    const checks = command.input.TransactItems?.map(item => item.ConditionCheck).filter(Boolean) ?? [];
    const taskCheck = checks.find(check => check?.Key?.sk === `TASK#${runId}`);
    if (taskCheck?.ExpressionAttributeValues?.[":taskInstance"] !== taskInstanceArn
      || !taskCheck.ConditionExpression?.includes("taskArn=:taskInstance")) throw canceled();
    const manifestCheck = checks.find(check => check?.Key?.sk === `APPROVED_FORM_MANIFEST#${runId}`);
    if (!currentManifest || manifestCheck?.ExpressionAttributeValues?.[":formArtifact"]
      !== currentManifest.artifactId || manifestCheck?.ExpressionAttributeValues?.[":formSha"]
      !== currentManifest.sha256 || JSON.stringify(manifestCheck?.ExpressionAttributeValues?.[":questions"])
      !== JSON.stringify(currentManifest.approvedQuestions)
      || JSON.stringify(manifestCheck?.ExpressionAttributeValues?.[":materials"])
        !== JSON.stringify(currentManifest.providerMaterials)) throw canceled();
    const pointerCheck = checks.find(check => check?.Key?.sk === `PROVIDER_INPUTS_CURRENT#${runId}`);
    if (currentPointer ? pointerCheck?.ExpressionAttributeValues?.[":attestation"]
      !== currentPointer.attestationId || pointerCheck?.ExpressionAttributeValues?.[":formFingerprint"]
      !== currentPointer.formFingerprint : pointerCheck?.ConditionExpression
        !== "attribute_not_exists(pk)") throw canceled();
    if (currentProvider && !checks.some(check => check?.Key?.sk === currentProvider?.sk
      && check?.ExpressionAttributeValues?.[":expiry"] === currentProvider?.expiresAtEpoch
      && Number(check?.ExpressionAttributeValues?.[":minProviderExpiry"])
        < Number(currentProvider?.expiresAtEpoch)
      && currentProvider?.state === "attested")) throw canceled();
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
    () => clockNow * 1000);
  return { claim, commands, send, claimed: () => claimed,
    replaceManifest: () => { currentManifest = { ...manifest,
      artifactId: "00000000-0000-4000-8000-000000000009" }; },
    removeManifest: () => { currentManifest = undefined; },
    addMaterials: (expiresAtEpoch = now + 60) => {
      const attestationId = "00000000-0000-4000-8000-000000000010";
      const material = { attestationId, sha256: "e".repeat(64),
        capturedAtEpoch: now - 10, expiresAtEpoch };
      currentManifest = { ...manifest, providerMaterials: material };
      currentPointer = { pk: `CANDIDATE#${candidateId}`,
        sk: `PROVIDER_INPUTS_CURRENT#${runId}`, attestationId, formFingerprint };
      currentProvider = { pk: `CANDIDATE#${candidateId}`,
        sk: `PROVIDER_INPUTS#${runId}#${attestationId}`, candidateId, runId,
        jobKey: officialJobKey(job), leadId, leaseToken, consentVersion: 1,
        postUrl, formFingerprint, materialsSha256: material.sha256,
        capturedAtEpoch: material.capturedAtEpoch, expiresAtEpoch,
        captureArtifactId: "00000000-0000-4000-8000-000000000011", state: "attested" };
    },
    replacePointer: () => { currentPointer = { ...currentPointer,
      attestationId: "00000000-0000-4000-8000-000000000012" }; },
    revokeProvider: () => { currentProvider = { ...currentProvider, state: "revoked" }; },
    setTransactionError: (error: Error) => { transactionError = error; },
    beforeTransaction: (fn: () => void) => { beforeTransaction = fn; },
    advanceClock: (epoch: number) => { clockNow = epoch; },
    advanceClockOnProviderRead: (epoch: number) => { clockAfterProviderRead = epoch; },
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
      { pk: `CANDIDATE#${candidateId}`, sk: `APPROVED_FORM_MANIFEST#${runId}` },
      { pk: `CANDIDATE#${candidateId}`, sk: `PROVIDER_INPUTS_CURRENT#${runId}` },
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
    expect(checks[12]?.ConditionCheck?.TableName).toBe("entitlement-table");
    expect(checks[12]?.ConditionCheck?.ConditionExpression)
      .toBe("attribute_exists(pk) AND #record = :approvedRecord");
    expect(checks[12]?.ConditionCheck?.ExpressionAttributeNames)
      .toEqual({ "#record": "record" });
    expect(checks[12]?.ConditionCheck?.ExpressionAttributeValues)
      .toMatchObject({ ":approvedRecord": entitlement });
    expect(checks[13]?.ConditionCheck?.ExpressionAttributeValues)
      .toMatchObject({ ":revision": binding.entitlementRevision });
    expect(checks[10]?.ConditionCheck?.ExpressionAttributeValues)
      .toMatchObject({ ":formArtifact": formArtifactId, ":formSha": formSha,
        ":owner": leaseToken, ":job": officialJobKey(job) });
    expect(checks[11]?.ConditionCheck?.ConditionExpression)
      .toBe("attribute_not_exists(pk)");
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
    f.setTransactionError(new Error("Dynamo unavailable"));
    await expect(f.claim.claimOneSend(binding)).rejects.toThrow("Dynamo unavailable");
  });

  it("returns no send authorization when any transactional fence fails", async () => {
    const f = fixture();
    f.setTransactionError(canceled());
    expect(await f.claim.claimOneSend(binding)).toBe(false);
  });

  it("refuses a missing or replaced encrypted manifest before the claim", async () => {
    for (const change of ["missing", "replaced"] as const) {
      const f = fixture();
      if (change === "missing") f.removeManifest();
      else f.replaceManifest();
      expect(await f.claim.claimOneSend(binding)).toBe(false);
      expect(f.claimed()).toBe(false);
    }
  });

  it("fences an attested provider row and current pointer in the same transaction", async () => {
    const f = fixture();
    f.addMaterials();
    expect(await f.claim.claimOneSend(binding)).toBe(true);
    const write = f.commands.find(command => command instanceof TransactWriteCommand) as TransactWriteCommand;
    const checks = write.input.TransactItems?.map(item => item.ConditionCheck).filter(Boolean) ?? [];
    expect(checks.find(check => check?.Key?.sk === `PROVIDER_INPUTS_CURRENT#${runId}`)
      ?.ExpressionAttributeValues?.[":attestation"])
      .toBe("00000000-0000-4000-8000-000000000010");
    expect(checks.find(check => String(check?.Key?.sk).startsWith(`PROVIDER_INPUTS#${runId}#`))
      ?.ConditionExpression).toContain("expiresAtEpoch>:minProviderExpiry");
  });

  it("refuses expired materials and a changed current pointer", async () => {
    const expired = fixture();
    expired.addMaterials(now);
    expect(await expired.claim.claimOneSend(binding)).toBe(false);
    const replaced = fixture();
    replaced.addMaterials();
    replaced.replacePointer();
    expect(await replaced.claim.claimOneSend(binding)).toBe(false);
  });

  it("rejects manifest replacement and material-pointer revocation after preflight", async () => {
    const changed = fixture();
    changed.beforeTransaction(() => changed.replaceManifest());
    expect(await changed.claim.claimOneSend(binding)).toBe(false);
    expect(changed.claimed()).toBe(false);
    const revoked = fixture();
    revoked.addMaterials();
    revoked.beforeTransaction(() => revoked.replacePointer());
    expect(await revoked.claim.claimOneSend(binding)).toBe(false);
    expect(revoked.claimed()).toBe(false);
    const providerRevoked = fixture();
    providerRevoked.addMaterials();
    providerRevoked.beforeTransaction(() => providerRevoked.revokeProvider());
    expect(await providerRevoked.claim.claimOneSend(binding)).toBe(false);
    expect(providerRevoked.claimed()).toBe(false);
  });

  it("rejects material expiry after preflight and before the atomic claim", async () => {
    const f = fixture();
    f.addMaterials(now + 1);
    f.advanceClockOnProviderRead(now + 1);
    expect(await f.claim.claimOneSend(binding)).toBe(false);
    expect(f.claimed()).toBe(false);
  });

  it("requires more than thirty seconds of provider validity at claim time", async () => {
    const boundary = fixture();
    boundary.addMaterials(now + 30);
    expect(await boundary.claim.claimOneSend(binding)).toBe(false);
    expect(boundary.claimed()).toBe(false);
    const valid = fixture();
    valid.addMaterials(now + 31);
    expect(await valid.claim.claimOneSend(binding)).toBe(true);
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

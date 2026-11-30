import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { mintArtifactRunCapability } from "../src/cloud/artifact-credential-broker.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { executeRunStateRequest } from "../src/cloud/run-state-broker.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const leadId = "44444444-4444-4444-8444-444444444444";
const attestationId = "55555555-5555-4555-8555-555555555555";
const now = 1_800_000_000;
const secret = Buffer.alloc(32, 11);
const capability = mintArtifactRunCapability(candidateId, runId, secret, now);
const job = { provider: "greenhouse", employerId: "fictional", requisitionId: "1234" };
const jobKey = officialJobKey(job);
const postingUrl = "https://job-boards.greenhouse.io/fictional/jobs/1234";
const taskDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-reviewed:3";
const reviewer = "arn:aws:iam::123456789012:user/reviewer";
const pk = `CANDIDATE#${candidateId}`;
const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", leadId, jobKey,
  status: "open", canonicalUrl: postingUrl, expiresAt: now + 400,
  verifiedAtEpoch: (now - 100) * 1000,
  sourceKey: `SOURCE#${"a".repeat(64)}`,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: postingUrl, title: "Fictional engineer", company: "Fictional",
    location: null, descriptionText: "Test only", sourcePublishedAt: null } };
const materialRow = { pk, sk: `PROVIDER_INPUTS#${runId}#${attestationId}`,
  candidateId, runId, jobKey, leadId, leaseToken, consentVersion: 1,
  postUrl: `${postingUrl}/apply`, formFingerprint: "b".repeat(64),
  materialsSha256: "c".repeat(64), expiresAtEpoch: now + 300,
  state: "attested" };

function ledger(overrides: Record<string, unknown> = {}) {
  const rows: Record<string, unknown> = {
    [`${pk}|TASK#${runId}`]: { pk, sk: `TASK#${runId}`, candidateId, runId,
      capability, state: "started", realSubmission: true, taskDefinitionArn },
    [`${pk}|RUN#${runId}`]: { pk, sk: `RUN#${runId}`, candidateId, runId,
      subjectId: "fictional-subject", consentVersion: 1, job, jobKey, leadId,
      profileArtifactId: "66666666-6666-4666-8666-666666666666" },
    [`${pk}|CONSENT#${runId}`]: { pk, sk: `CONSENT#${runId}`, runId,
      version: 1, state: "granted" },
    [`${pk}|LEASE`]: { pk, sk: "LEASE", runId, ownerToken: leaseToken,
      expiresAt: now + 300 },
    [`${pk}|REAL_SUBMISSION_PERMIT#${runId}`]: { pk,
      sk: `REAL_SUBMISSION_PERMIT#${runId}`, candidateId, runId,
      state: "approved", jobKey, leadId, reviewedPostingUrl: postingUrl,
      reviewedLeadFingerprint: officialLeadReviewFingerprint(lead),
      consentVersion: 1, taskDefinitionArn, approvedBy: reviewer,
      approvedAtEpoch: now - 10, expiresAtEpoch: now + 300 },
    [`LEAD#${leadId}|VERIFIED`]: lead,
    [`${pk}|PROVIDER_INPUTS_CURRENT#${runId}`]: { pk,
      sk: `PROVIDER_INPUTS_CURRENT#${runId}`, attestationId,
      formFingerprint: materialRow.formFingerprint },
    [`${pk}|PROVIDER_INPUTS#${runId}#${attestationId}`]: materialRow,
    ...overrides,
  };
  const send = vi.fn(async (command: GetCommand | QueryCommand) => {
    if (command instanceof QueryCommand) return { Items: [{ pk: "SUBJECT#fictional-subject",
      sk: "ENTITLEMENT#test", record: { kind: "free-grant",
      subjectId: "fictional-subject", grantId: "test", approvedBy: "staging",
      startsAt: "2020-01-01T00:00:00Z", endsAt: "2099-01-01T00:00:00Z",
      revokedAt: null } }] };
    if (!(command instanceof GetCommand) || command.input.ConsistentRead !== true)
      throw new Error("Unexpected ledger request");
    return { Item: rows[`${command.input.Key?.pk}|${command.input.Key?.sk}`] };
  });
  return { send, client: { send } as unknown as DynamoDBDocumentClient };
}

const config = { ledgerTable: "openapply-staging-run-ledger", entitlementTable: "entitlements",
  reviewedGreenhouseTaskArn: taskDefinitionArn, reviewedOperatorIds: [reviewer] };
const ownerMaterial = { launch: vi.fn(async () => "started" as const),
  status: vi.fn(async () => "running" as const),
  stop: vi.fn(async () => "stopped" as const) };
const dependencies = { ownerMaterial, clock: () => now * 1000 };
const request = (operation: string, db: DynamoDBDocumentClient) =>
  executeRunStateRequest({ operation, leaseToken }, capability, secret, now,
    db, config, dependencies);

describe("broker owner-material continuation", () => {
  it("derives launch, status, and stop scope from the signed run", async () => {
    const store = ledger();
    const expected = { candidateId, runId, leaseToken, jobKey, leadId, consentVersion: 1 };
    expect(await request("ownerMaterialLaunch", store.client)).toBe("started");
    expect(await request("ownerMaterialStatus", store.client)).toBe("running");
    expect(await request("ownerMaterialStop", store.client)).toBe("stopped");
    expect(ownerMaterial.launch).toHaveBeenCalledWith(expected);
    expect(ownerMaterial.status).toHaveBeenCalledWith(expected);
    expect(ownerMaterial.stop).toHaveBeenCalledWith(expected);
    expect(store.send.mock.calls.every(([command]) => !(command instanceof GetCommand)
      || command.input.Key?.pk === pk || command.input.Key?.pk === `LEAD#${leadId}`)).toBe(true);
  });

  it("reads only a current, exact-run attested material binding", async () => {
    expect(await request("readCommittedProviderMaterials", ledger().client)).toEqual({
      attestationId, leadId, formFingerprint: materialRow.formFingerprint,
      materialsSha256: materialRow.materialsSha256, postUrl: materialRow.postUrl,
      expiresAtEpoch: materialRow.expiresAtEpoch,
    });
    for (const overrides of [
      { [`${pk}|PROVIDER_INPUTS_CURRENT#${runId}`]: { attestationId,
        formFingerprint: "d".repeat(64) } },
      { [`${pk}|PROVIDER_INPUTS#${runId}#${attestationId}`]:
        { ...materialRow, leaseToken: "77777777-7777-4777-8777-777777777777" } },
      { [`${pk}|PROVIDER_INPUTS#${runId}#${attestationId}`]:
        { ...materialRow, leadId: "88888888-8888-4888-8888-888888888888" } },
    ]) {
      expect(await request("readCommittedProviderMaterials", ledger(overrides).client)).toBeNull();
    }
  });
});

import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { handleAwsOwnerMaterialBrokerRead }
  from "../src/cloud/aws-owner-material-broker-read.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const artifactId = "44444444-4444-4444-8444-444444444444";
const leadId = "55555555-5555-4555-8555-555555555555";
const taskId = "a".repeat(32);
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`;
const jobKey = `JOB#${"a".repeat(64)}`;
const browserDefinitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-browser:3";
const postingUrl = "https://job-boards.greenhouse.io/fictional/jobs/1234";
const lead = { leadId, jobKey, status: "open", canonicalUrl: postingUrl,
  expiresAt: 2_000, sourceKey: `SOURCE#${"b".repeat(64)}`,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: postingUrl, title: "Fictional engineer", company: "Fictional",
    location: null, descriptionText: "Test only", sourcePublishedAt: null } };
const leadFingerprint = officialLeadReviewFingerprint(lead);
const config = { region: "us-east-1",
  kmsEndpointUrl: "https://vpce-a1b2c3-def.kms.us-east-1.vpce.amazonaws.com", taskRoleArn:
  "arn:aws:iam::123456789012:role/openapply-owner-material",
  clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed",
  privateVpceId: "vpce-a1b2c3", ledgerTable: "openapply-staging-run-ledger",
  artifactBucket: "openapply-staging-artifacts",
  kmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/11111111-1111-4111-8111-111111111111",
  entitlementTable: "openapply-staging-entitlements",
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-owner-material:7" };
const rows: Record<string, unknown> = {
  [`OWNER_TASK#${runId}`]: { candidateId, runId, purpose: "provider-material",
    state: "started", taskArn, leaseToken, expiresAt: 2_000, jobKey, leadId,
    consentVersion: 1, taskDefinitionArn: config.taskDefinitionArn,
    taskRoleArn: config.taskRoleArn },
  [`RUN#${runId}`]: { candidateId, runId, profileArtifactId: artifactId,
    jobKey, leadId, consentVersion: 1, subjectId: "fictional-subject",
    job: { provider: "greenhouse", employerId: "fictional", requisitionId: "1234" } },
  LEASE: { ownerToken: leaseToken, runId, expiresAt: 2_000 },
  [`CONSENT#${runId}`]: { runId, version: 1, state: "granted", scope: "apply-one-job" },
  [`REAL_SUBMISSION_PERMIT#${runId}`]: { candidateId, runId, state: "approved",
    jobKey, leadId, consentVersion: 1, expiresAtEpoch: 2_000,
    reviewedPostingUrl: postingUrl, reviewedLeadFingerprint: leadFingerprint,
    taskDefinitionArn: browserDefinitionArn },
  [`TASK#${runId}`]: { candidateId, runId, state: "started", realSubmission: true,
    taskDefinitionArn: browserDefinitionArn },
  [`REVIEWED_FORM_ACTION#${runId}`]: { candidateId, runId, state: "reviewed",
    jobKey, leadId, consentVersion: 1, ownerToken: leaseToken,
    taskDefinitionArn: browserDefinitionArn, expiresAtEpoch: 2_000,
    postUrl: `${postingUrl}/apply`, reviewedLeadFingerprint: leadFingerprint },
  [jobKey]: { state: "submit_intent", runId, ownerToken: leaseToken,
    consentVersion: 1, receiptArtifactId: "66666666-6666-4666-8666-666666666666" },
  VERIFIED: lead,
};
const event = { httpMethod: "POST", pathParameters: { candidateId, runId },
  body: JSON.stringify({ kind: "read-profile", candidateId, runId, leaseToken, taskArn,
    artifactId, objectKey: `candidates/${candidateId}/artifacts/${artifactId}`,
    encryptionContext: { application: "openapply", version: "1",
      candidateId, artifactId } }),
  requestContext: { identity: { vpceId: "vpce-a1b2c3", userArn:
    `arn:aws:sts::123456789012:assumed-role/openapply-owner-material/${taskId}` } } };

function fake(overrides: Record<string, unknown> = {}) {
  const db = { send: vi.fn(async (command: GetCommand) => {
    expect(command.input.ConsistentRead).toBe(true);
    return { Item: { ...rows, ...overrides }[String(command.input.Key?.sk)] };
  }) };
  const plaintext = Buffer.from("fictional approved profile");
  const readProfile = vi.fn(async () => plaintext);
  const hasActivePaidAccess = vi.fn(async () => true);
  return { db, plaintext, readProfile, hasActivePaidAccess };
}

describe("AWS material broker read adapter with fake AWS ports", () => {
  it("reads only the current approved profile and zeroes the plaintext", async () => {
    const ports = fake();
    const result = await handleAwsOwnerMaterialBrokerRead(event, config,
      ports as never, 1_999);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).result.bytes)
      .toBe(Buffer.from("fictional approved profile").toString("base64"));
    expect(ports.readProfile).toHaveBeenCalledWith(candidateId, artifactId);
    expect(ports.plaintext.every(byte => byte === 0)).toBe(true);
  });

  it("denies a rotated lease, deletion, wrong profile, and write operation", async () => {
    const cases = [
      { event, overrides: { LEASE: { ownerToken:
        "77777777-7777-4777-8777-777777777777", runId, expiresAt: 2_000 } } },
      { event, overrides: { DELETED: { state: "pending" } } },
      { event: { ...event, body: event.body.replace(artifactId,
        "88888888-8888-4888-8888-888888888888") }, overrides: {} },
      { event: { ...event, body: JSON.stringify({ kind: "reserve-attempt",
        candidateId, runId, leaseToken, taskArn }) }, overrides: {} },
    ];
    for (const item of cases) {
      const ports = fake(item.overrides);
      const result = await handleAwsOwnerMaterialBrokerRead(item.event, config,
        ports as never, 1_999);
      expect(result.statusCode).toBe(403);
      expect(ports.readProfile).not.toHaveBeenCalled();
    }
  });
});

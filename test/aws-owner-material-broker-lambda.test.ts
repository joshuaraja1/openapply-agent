import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { handleAwsOwnerMaterialBrokerLambda, ownerMaterialLambdaConfig }
  from "../src/cloud/aws-owner-material-broker-lambda.js";
import { officialLeadReviewFingerprint } from "../src/cloud/real-submission-permit.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { greenhouseFormFingerprint } from "../src/browser/greenhouse-question-snapshot.js";
import { canonicalProviderCapture, type ProviderCapturePayload }
  from "../src/cloud/provider-material-attestation.js";
import { providerMaterialRecordSha256 }
  from "../src/cloud/provider-material-operation-id.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const artifactId = "44444444-4444-4444-8444-444444444444";
const leadId = "55555555-5555-4555-8555-555555555555";
const taskId = "a".repeat(32);
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`;
const roleArn = "arn:aws:iam::123456789012:role/openapply-owner-material";
const ownerDefinition = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-owner-material:7";
const browserDefinition = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-browser:3";
const job = { provider: "greenhouse" as const, employerId: "fictional", requisitionId: "1234" };
const jobKey = officialJobKey(job);
const postingUrl = "https://job-boards.greenhouse.io/fictional/jobs/1234";
const lead = { leadId, jobKey, status: "open", canonicalUrl: postingUrl,
  expiresAt: 2_000, sourceKey: `SOURCE#${"b".repeat(64)}`,
  provenance: { kind: "official-ats-api", provider: "greenhouse",
    sourceUrl: postingUrl, title: "Fictional engineer", company: "Fictional",
    location: null, descriptionText: "Test only", sourcePublishedAt: null } };
const fingerprint = officialLeadReviewFingerprint(lead);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const secretArn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:openapply/staging/owner-material/key-a1b2c3";
const config = { region: "us-east-1", ledgerTable: "openapply-staging-run-ledger",
  kmsEndpointUrl: "https://vpce-a1b2c3-def.kms.us-east-1.vpce.amazonaws.com",
  secretsEndpointUrl:
    "https://vpce-d4e5f6-abc.secretsmanager.us-east-1.vpce.amazonaws.com",
  entitlementTable: "openapply-staging-entitlements", artifactBucket: "openapply-staging-artifacts",
  kmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/11111111-1111-4111-8111-111111111111",
  taskRoleArn: roleArn, reviewedTaskRoleArn: roleArn,
  taskDefinitionArn: ownerDefinition, reviewedTaskDefinitionArn: ownerDefinition,
  clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed",
  reviewedClusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed",
  privateVpceId: "vpce-a1b2c3", signingSecretArn: secretArn,
  attestedBy: "owner-1", ownerPublicKeyPem: publicPem,
  reviewerPublicKeys: new Map([["reviewer-1", publicPem]]) };
const question = { name: "first_name", id: "first_name", kind: "text" as const,
  inputType: "text", multiple: false, accept: null, group: null,
  label: "First name", question: "First name", required: true,
  choices: [], fingerprint: "a".repeat(64) };
const snapshot = { jobKey,
  embedUrl: "https://job-boards.greenhouse.io/embed/job_app?for=fictional&token=1234",
  postUrl: `${postingUrl}/apply`, hiddenNames: ["authenticity_token"],
  questions: [question], formFingerprint: "" };
snapshot.formFingerprint = greenhouseFormFingerprint(snapshot);
const capture: ProviderCapturePayload = { version: 1, candidateId, runId,
  jobKey, leadId, leaseToken, consentVersion: 1, postUrl: `${postingUrl}/apply`,
  formFingerprint: snapshot.formFingerprint, capturedAtEpoch: 1_998,
  expiresAtEpoch: 2_000, snapshot,
  hiddenValues: [{ name: "authenticity_token", value: "fictional-value" }],
  files: [], attestedBy: "owner-1" };
const rows: Record<string, unknown> = {
  [`OWNER_TASK#${runId}`]: { candidateId, runId, purpose: "provider-material",
    state: "started", taskArn, leaseToken, expiresAt: 2_000, jobKey, leadId,
    consentVersion: 1, taskDefinitionArn: ownerDefinition, taskRoleArn: roleArn },
  [`RUN#${runId}`]: { candidateId, runId, profileArtifactId: artifactId,
    jobKey, leadId, consentVersion: 1, subjectId: "fictional-subject", job },
  LEASE: { ownerToken: leaseToken, runId, expiresAt: 2_000 },
  [`CONSENT#${runId}`]: { runId, version: 1, state: "granted", scope: "apply-one-job" },
  [`REAL_SUBMISSION_PERMIT#${runId}`]: { candidateId, runId, state: "approved",
    jobKey, leadId, consentVersion: 1, expiresAtEpoch: 2_000,
    reviewedPostingUrl: postingUrl, reviewedLeadFingerprint: fingerprint,
    taskDefinitionArn: browserDefinition },
  [`TASK#${runId}`]: { candidateId, runId, state: "started", realSubmission: true,
    taskDefinitionArn: browserDefinition },
  [`REVIEWED_FORM_ACTION#${runId}`]: { candidateId, runId, state: "reviewed",
    jobKey, leadId, consentVersion: 1, ownerToken: leaseToken,
    taskDefinitionArn: browserDefinition, expiresAtEpoch: 2_000,
    postUrl: `${postingUrl}/apply`, reviewedLeadFingerprint: fingerprint },
  [jobKey]: { state: "submit_intent", runId, ownerToken: leaseToken,
    consentVersion: 1, receiptArtifactId: "66666666-6666-4666-8666-666666666666" },
  VERIFIED: lead,
};
function fake(overrides: Record<string, unknown> = {}) {
  const plaintext = Buffer.from("fictional approved profile");
  const run = { candidateId, runId, profileArtifactId: artifactId,
    jobKey, leadId, leaseToken, consentVersion: 1,
    subjectId: "fictional-subject", receiptArtifactId:
      "66666666-6666-4666-8666-666666666666", job,
    postUrl: `${postingUrl}/apply` };
  return { db: { send: vi.fn(async (command: GetCommand) => ({
    Item: { ...rows, ...overrides }[String(command.input.Key?.sk)],
  })) }, plaintext,
  vault: { read: vi.fn(async () => plaintext),
    readProviderInputs: vi.fn(async () => Buffer.from("fictional signed capture")),
    readVerifiedJobPdf: vi.fn(async () => Buffer.from("%PDF-" + "x".repeat(100))),
    putProviderInputs: vi.fn(async (_candidateId: string, _runId: string,
      _artifactId: string, _bytes: Buffer) => {}),
    putVerifiedJobPdf: vi.fn(async (_candidateId: string, _runId: string,
      _artifactId: string, _bytes: Buffer) => {}) },
  ledger: { loadCurrentRun: vi.fn(async () => run),
    reserveProviderAttempt: vi.fn(async () => {}),
    commitProviderMaterials: vi.fn(async () => {}) },
  hasActivePaidAccess: vi.fn(async () => true),
  readSigningSecret: vi.fn(async () => privatePem) };
}
const baseEvent = { httpMethod: "POST", pathParameters: { candidateId, runId },
  requestContext: { identity: { vpceId: "vpce-a1b2c3", userArn:
    `arn:aws:sts::123456789012:assumed-role/openapply-owner-material/${taskId}` } } };
const signEvent = { ...baseEvent,
  resource: "/owner-material/sign/{candidateId}/{runId}",
  path: `/staging/owner-material/sign/${candidateId}/${runId}`,
  headers: { "x-openapply-lease-token": leaseToken,
    "x-openapply-task-arn": taskArn,
    "x-openapply-signing-secret-arn": secretArn },
  body: JSON.stringify(capture) };
const readEvent = { ...baseEvent,
  resource: "/owner-material/operation/{candidateId}/{runId}",
  path: `/staging/owner-material/operation/${candidateId}/${runId}`,
  body: JSON.stringify({ kind: "read-profile", candidateId, runId,
    leaseToken, taskArn, artifactId,
    objectKey: `candidates/${candidateId}/artifacts/${artifactId}`,
    encryptionContext: { application: "openapply", version: "1",
      candidateId, artifactId } }) };

describe("disabled owner material Lambda route dispatch", () => {
  it("signs an exact capture without returning a reusable key", async () => {
    const ports = fake();
    const result = await handleAwsOwnerMaterialBrokerLambda(signEvent, config,
      ports as never, 1_999);
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toContain("PRIVATE KEY");
    expect(result.body).toMatch(/^[A-Za-z0-9+/]{86}==$/);
    expect(verify(null, canonicalProviderCapture(capture), publicKey,
      Buffer.from(result.body, "base64"))).toBe(true);
    expect(ports.readSigningSecret).toHaveBeenCalledOnce();
  });

  it("reads only the approved profile on the operation route", async () => {
    const ports = fake();
    const result = await handleAwsOwnerMaterialBrokerLambda(readEvent, config,
      ports as never, 1_999);
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body).result.bytes)
      .toBe(Buffer.from("fictional approved profile").toString("base64"));
    expect(ports.plaintext.every(byte => byte === 0)).toBe(true);
    expect(ports.readSigningSecret).not.toHaveBeenCalled();
  });

  it("loads the run and exact lead, then reserves and conditionally commits through the ledger", async () => {
    const ports = fake();
    const request = (operation: Record<string, unknown>) => ({ ...readEvent,
      body: JSON.stringify({ candidateId, runId, leaseToken, taskArn, ...operation }) });
    expect((await handleAwsOwnerMaterialBrokerLambda(request({ kind: "load-run" }),
      config, ports as never, 1_999)).statusCode).toBe(200);
    const leadResult = await handleAwsOwnerMaterialBrokerLambda(request({ kind: "read-lead" }),
      config, ports as never, 1_999);
    expect(JSON.parse(leadResult.body).result.leadId).toBe(leadId);
    const record = { attestationId: "77777777-7777-4777-8777-777777777777",
      candidateId, runId, leaseToken, jobKey, leadId };
    const reserved = await handleAwsOwnerMaterialBrokerLambda(request({
      kind: "reserve-attempt", record, captureArtifactId: artifactId }),
    config, ports as never, 1_999);
    expect(reserved.statusCode).toBe(200);
    expect(ports.ledger.reserveProviderAttempt)
      .toHaveBeenCalledWith(record, artifactId);
    const committed = await handleAwsOwnerMaterialBrokerLambda(request({
      kind: "commit-materials", record, captureArtifactId: artifactId,
      materialsSha256: "c".repeat(64) }), config, ports as never, 1_999);
    expect(committed.statusCode).toBe(200);
    expect(ports.ledger.commitProviderMaterials)
      .toHaveBeenCalledWith(record, artifactId, "c".repeat(64));
    const changed = await handleAwsOwnerMaterialBrokerLambda(request({
      kind: "reserve-attempt", record: { ...record,
        leaseToken: "88888888-8888-4888-8888-888888888888" },
      captureArtifactId: artifactId }), config, ports as never, 1_999);
    expect(changed.statusCode).toBe(403);
    expect(ports.ledger.reserveProviderAttempt).toHaveBeenCalledTimes(1);
  });

  it("creates encrypted inputs only after a matching pending attempt", async () => {
    const attestationId = "77777777-7777-4777-8777-777777777777";
    const attemptKey = `PROVIDER_INPUTS_ATTEMPT#${runId}#${attestationId}`;
    const attempt = { candidateId, runId, leaseToken, attestationId,
      captureArtifactId: artifactId, state: "pending", expiresAtEpoch: 2_000 };
    const ports = fake({ [attemptKey]: attempt });
    const operation = { kind: "create-provider-inputs", candidateId, runId,
      leaseToken, taskArn, attestationId, artifactId,
      objectKey: `candidates/${candidateId}/runs/${runId}/provider-inputs/${artifactId}`,
      encryptionContext: { application: "openapply", version: "1",
        candidateId, artifactId, purpose: "provider-inputs" },
      bytesBase64: Buffer.from("fictional signed capture").toString("base64") };
    const request = { ...readEvent, body: JSON.stringify(operation) };
    expect((await handleAwsOwnerMaterialBrokerLambda(request, config,
      ports as never, 1_999)).statusCode).toBe(200);
    expect(ports.vault.putProviderInputs).toHaveBeenCalledOnce();
    const supplied = ports.vault.putProviderInputs.mock.calls[0]?.[3] as Buffer;
    expect(supplied.every(byte => byte === 0)).toBe(true);
    const expired = fake({ [attemptKey]: { ...attempt, expiresAtEpoch: 1_999 } });
    expect((await handleAwsOwnerMaterialBrokerLambda(request, config,
      expired as never, 1_999)).statusCode).toBe(403);
    expect(expired.vault.putProviderInputs).not.toHaveBeenCalled();
    for (const invalidExpiry of [undefined, "2000", 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const malformed = fake({ [attemptKey]: { ...attempt,
        expiresAtEpoch: invalidExpiry } });
      expect((await handleAwsOwnerMaterialBrokerLambda(request, config,
        malformed as never, 1_999)).statusCode).toBe(403);
      expect(malformed.vault.putProviderInputs).not.toHaveBeenCalled();
    }
  });

  it("reconciles only an exact mutation ID, object key and content digest", async () => {
    const attestationId = "77777777-7777-4777-8777-777777777777";
    const attemptKey = `PROVIDER_INPUTS_ATTEMPT#${runId}#${attestationId}`;
    const attempt = { candidateId, runId, leaseToken, attestationId,
      captureArtifactId: artifactId, state: "pending", expiresAtEpoch: 2_000 };
    const ports = fake({ [attemptKey]: attempt });
    const status = { kind: "mutation-status", candidateId, runId, leaseToken,
      taskArn, operationKind: "create-provider-inputs", operationId: attestationId,
      attestationId, captureArtifactId: artifactId, artifactId,
      objectKey: `candidates/${candidateId}/runs/${runId}/provider-inputs/${artifactId}`,
      contentSha256: createHash("sha256").update("fictional signed capture").digest("hex") };
    const send = (operation: unknown) => handleAwsOwnerMaterialBrokerLambda(
      { ...readEvent, body: JSON.stringify(operation) }, config, ports as never, 1_999);
    expect(JSON.parse((await send(status)).body)).toEqual({ result: { applied: true } });
    expect(JSON.parse((await send({ ...status, contentSha256: "0".repeat(64) })).body))
      .toEqual({ result: { applied: false } });
    expect((await send({ ...status, operationId: artifactId })).statusCode).toBe(403);
    expect((await send({ ...status, objectKey: "wrong" })).statusCode).toBe(403);
    expect(ports.vault.readProviderInputs).toHaveBeenCalledTimes(2);
    const recordSha256 = providerMaterialRecordSha256({ candidateId, runId,
      leaseToken, attestationId });
    const reserveStatus = { ...status, operationKind: "reserve-attempt",
      recordSha256 };
    delete (reserveStatus as Partial<typeof status>).artifactId;
    delete (reserveStatus as Partial<typeof status>).objectKey;
    delete (reserveStatus as Partial<typeof status>).contentSha256;
    const reserved = fake({ [attemptKey]: { ...attempt, recordSha256 } });
    expect(JSON.parse((await handleAwsOwnerMaterialBrokerLambda({ ...readEvent,
      body: JSON.stringify(reserveStatus) }, config, reserved as never, 1_999)).body))
      .toEqual({ result: { applied: true } });
    expect(JSON.parse((await handleAwsOwnerMaterialBrokerLambda({ ...readEvent,
      body: JSON.stringify({ ...reserveStatus, recordSha256: "0".repeat(64) }) },
    config, reserved as never, 1_999)).body)).toEqual({ result: { applied: false } });
    const committed = fake({
      [attemptKey]: { ...attempt, state: "committed", recordSha256 },
      [`PROVIDER_INPUTS_CURRENT#${runId}`]: { attestationId },
      [`PROVIDER_INPUTS#${runId}#${attestationId}`]: { state: "attested",
        candidateId, runId, leaseToken, attestationId, captureArtifactId: artifactId,
        materialsSha256: "f".repeat(64), jobKey, leadId },
    });
    const commitStatus = { ...reserveStatus, operationKind: "commit-materials",
      materialsSha256: "f".repeat(64) };
    const commitRequest = { ...readEvent, body: JSON.stringify(commitStatus) };
    expect(JSON.parse((await handleAwsOwnerMaterialBrokerLambda(commitRequest, config,
      committed as never, 1_999)).body)).toEqual({ result: { applied: true } });
    expect(JSON.parse((await handleAwsOwnerMaterialBrokerLambda({ ...commitRequest,
      body: JSON.stringify({ ...commitStatus, materialsSha256: "0".repeat(64) }) },
    config, committed as never, 1_999)).body)).toEqual({ result: { applied: false } });
  });

  it("rejects old authorization, route confusion, and revocation before secret access", async () => {
    const cases = [
      { ...signEvent, path: signEvent.path.replace("/sign/", "/authorize/") },
      { ...signEvent, resource: readEvent.resource },
      { ...signEvent, body: "" },
      { ...signEvent, isBase64Encoded: true },
    ];
    for (const event of cases) {
      const ports = fake();
      expect((await handleAwsOwnerMaterialBrokerLambda(event, config,
        ports as never, 1_999)).statusCode).toBe(403);
      expect(ports.readSigningSecret).not.toHaveBeenCalled();
    }
    const revoked = fake({ DELETED: { state: "pending" } });
    expect((await handleAwsOwnerMaterialBrokerLambda(signEvent, config,
      revoked as never, 1_999)).statusCode).toBe(403);
    expect(revoked.readSigningSecret).not.toHaveBeenCalled();
  });

  it("requires the disabled template's exact enabled flag and pinned public key", () => {
    const env: NodeJS.ProcessEnv = { OPENAPPLY_OWNER_MATERIAL_BROKER_ENABLED: "1",
      AWS_REGION: "us-east-1", RUN_LEDGER_TABLE_NAME: config.ledgerTable,
      ENTITLEMENT_TABLE_NAME: config.entitlementTable,
      ARTIFACT_BUCKET_NAME: config.artifactBucket,
      ARTIFACT_KMS_KEY_ARN: config.kmsKeyArn,
      BROKER_KMS_ENDPOINT_URL: "https://vpce-a1b2c3-def.kms.us-east-1.vpce.amazonaws.com",
      BROKER_SECRETS_ENDPOINT_URL:
        "https://vpce-d4e5f6-abc.secretsmanager.us-east-1.vpce.amazonaws.com",
      MATERIAL_TASK_ROLE_ARN: config.taskRoleArn,
      MATERIAL_TASK_DEFINITION_ARN: config.taskDefinitionArn,
      MATERIAL_CLUSTER_ARN: config.clusterArn,
      PRIVATE_EXECUTE_API_VPCE_ID: config.privateVpceId,
      SIGNING_SECRET_ARN: secretArn, OWNER_ATTESTER_ID: "owner-1",
      OWNER_PUBLIC_KEY_PEM_BASE64: Buffer.from(publicPem).toString("base64"),
      REVIEWER_PUBLIC_KEYS_BASE64: Buffer.from(JSON.stringify({
        "reviewer-1": publicPem })).toString("base64") };
    expect(ownerMaterialLambdaConfig(env).ownerPublicKeyPem).toBe(publicPem);
    expect(ownerMaterialLambdaConfig(env).kmsEndpointUrl)
      .toBe("https://vpce-a1b2c3-def.kms.us-east-1.vpce.amazonaws.com");
    expect(() => ownerMaterialLambdaConfig({ ...env,
      BROKER_KMS_ENDPOINT_URL: "https://kms.us-east-1.amazonaws.com" })).toThrow();
    expect(() => ownerMaterialLambdaConfig({ ...env,
      BROKER_SECRETS_ENDPOINT_URL:
        "https://vpce-d4e5f6-abc.secretsmanager.us-west-2.vpce.amazonaws.com" })).toThrow();
    expect(() => ownerMaterialLambdaConfig({ ...env,
      OPENAPPLY_OWNER_MATERIAL_BROKER_ENABLED: "0" })).toThrow();
    expect(() => ownerMaterialLambdaConfig({ ...env,
      OWNER_PUBLIC_KEY_PEM_BASE64: "invalid" })).toThrow();
  });
});

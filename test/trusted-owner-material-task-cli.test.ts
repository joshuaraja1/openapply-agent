import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { runTrustedOwnerMaterialTask, trustedOwnerMaterialEnvironment }
  from "../src/cloud/trusted-owner-material-task-cli.js";

const taskId = "a".repeat(32);
const clusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/reviewed";
const definitionArn = "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-owner-material:7";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const keyMap = Buffer.from(JSON.stringify({ "owner-1": publicPem }), "utf8").toString("base64");
const reviewerMap = Buffer.from(JSON.stringify({ "reviewer-1": publicPem }), "utf8").toString("base64");
const env: NodeJS.ProcessEnv = {
  NODE_ENV: "test",
  OPENAPPLY_OWNER_TASK_MODE: "greenhouse-material",
  OPENAPPLY_OWNER_MATERIAL_ENABLED: "1",
  OPENAPPLY_SUBMISSION_MODE: "disabled",
  ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/11111111-1111-4111-8111-111111111111",
  OPENAPPLY_PRIVATE_READ_BASE_URL:
    "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging",
  OPENAPPLY_PRIVATE_READ_ENDPOINT_ID: "vpce-a1b2c3",
  OPENAPPLY_PRIVATE_BROKER_BASE_URL:
    "https://klmnopqrst-vpce-d4e5f6.execute-api.us-east-1.amazonaws.com/staging",
  OPENAPPLY_PRIVATE_BROKER_ENDPOINT_ID: "vpce-d4e5f6",
  AWS_REGION: "us-east-1",
  OPENAPPLY_OWNER_TASK_DEFINITION_ARN: definitionArn,
  OPENAPPLY_OWNER_CLUSTER_ARN: clusterArn,
  OPENAPPLY_CANDIDATE_ID: "11111111-1111-4111-8111-111111111111",
  OPENAPPLY_RUN_ID: "22222222-2222-4222-8222-222222222222",
  OPENAPPLY_LEASE_TOKEN: "33333333-3333-4333-8333-333333333333",
  OPENAPPLY_OWNER_SIGNING_SECRET_ARN:
    "arn:aws:secretsmanager:us-east-1:123456789012:secret:openapply/staging/owner-material/key-a1b2c3",
  OPENAPPLY_OWNER_ATTESTER_ID: "owner-1",
  OPENAPPLY_OWNER_PUBLIC_KEYS_BASE64: keyMap,
  OPENAPPLY_REVIEWER_PUBLIC_KEYS_BASE64: reviewerMap,
  OPENAPPLY_RUN_LEDGER_TABLE: "openapply-staging-run-ledger",
  OPENAPPLY_ENTITLEMENT_TABLE: "openapply-staging-entitlements",
  OPENAPPLY_ARTIFACT_BUCKET: "openapply-staging-artifacts",
  OPENAPPLY_ARTIFACT_KMS_KEY_ARN:
    "arn:aws:kms:us-east-1:123456789012:key/11111111-1111-4111-8111-111111111111",
  OPENAPPLY_PRIVATE_WORK_ROOT: "/work",
  OPENAPPLY_TECTONIC_BIN: "/usr/local/bin/tectonic",
  OPENAPPLY_TECTONIC_CACHE: "/opt/tectonic-cache",
};

function metadataResponse(target: string, overrides: Record<string, unknown> = {}) {
  const response = new Response(JSON.stringify({
    TaskARN: `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`,
    Family: "openapply-staging-owner-material", Revision: "7", Cluster: clusterArn,
    ...overrides,
  }), { status: 200, headers: { "content-type": "application/json" } });
  Object.defineProperty(response, "url", { value: target });
  return response;
}

describe("trusted owner material task entry", () => {
  it("checks ECS identity and passes a per-payload broker signer, never a key", async () => {
    const metadataFetch = vi.fn(async (target: string) => metadataResponse(target));
    const issue = vi.fn(async (_config: unknown, _candidateId: string, _runId: string) => {});
    const signCapture = vi.fn(async (_config: unknown, _scope: unknown,
      _payload: unknown) => "signature");
    expect(await runTrustedOwnerMaterialTask(env, {
      metadataFetch: metadataFetch as typeof fetch, signCapture,
      issue,
    })).toBe("issued");
    expect(metadataFetch).toHaveBeenCalledOnce();
    const passedConfig = issue.mock.calls[0]?.[0] as unknown as { signCapture: (payload: unknown) => Promise<string>;
      ownerPrivateKeyPem?: string };
    expect(passedConfig.ownerPrivateKeyPem).toBeUndefined();
    expect(await passedConfig.signCapture({ candidateId: env.OPENAPPLY_CANDIDATE_ID })).toBe("signature");
    expect(signCapture).toHaveBeenCalledWith(expect.anything(), {
      candidateId: env.OPENAPPLY_CANDIDATE_ID, runId: env.OPENAPPLY_RUN_ID,
      leaseToken: env.OPENAPPLY_LEASE_TOKEN,
      taskArn: `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${taskId}`,
      signingSecretArn: env.OPENAPPLY_OWNER_SIGNING_SECRET_ARN,
    }, { candidateId: env.OPENAPPLY_CANDIDATE_ID });
    expect(signCapture.mock.calls[0]?.[0]).toEqual({
      privateBaseUrl: env.OPENAPPLY_PRIVATE_BROKER_BASE_URL,
      endpointId: env.OPENAPPLY_PRIVATE_BROKER_ENDPOINT_ID,
      region: "us-east-1",
    });
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({
      attestedBy: "owner-1", signCapture: expect.any(Function),
      expectedScope: { candidateId: env.OPENAPPLY_CANDIDATE_ID,
        runId: env.OPENAPPLY_RUN_ID, leaseToken: env.OPENAPPLY_LEASE_TOKEN },
      privateRead: expect.objectContaining({ endpointId: "vpce-a1b2c3" }),
      privateBroker: expect.objectContaining({ endpointId: "vpce-d4e5f6" }),
    }), env.OPENAPPLY_CANDIDATE_ID, env.OPENAPPLY_RUN_ID);
  });

  it("rejects disabled mode, wrong account/region, and malformed key configuration", () => {
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_OWNER_MATERIAL_ENABLED: "0" })).toThrow();
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_SUBMISSION_MODE: "enabled" })).toThrow();
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_OWNER_SIGNING_SECRET_ARN: env.OPENAPPLY_OWNER_SIGNING_SECRET_ARN!
        .replace("123456789012", "999999999999") })).toThrow();
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_OWNER_PUBLIC_KEYS_BASE64: "not-base64" })).toThrow();
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_PRIVATE_READ_BASE_URL: "https://example.com/staging" })).toThrow();
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_PRIVATE_BROKER_BASE_URL: env.OPENAPPLY_PRIVATE_READ_BASE_URL,
      OPENAPPLY_PRIVATE_BROKER_ENDPOINT_ID: env.OPENAPPLY_PRIVATE_READ_ENDPOINT_ID })).toThrow();
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_PRIVATE_BROKER_BASE_URL: "https://example.com/staging" })).toThrow();
    expect(() => trustedOwnerMaterialEnvironment({ ...env,
      OPENAPPLY_RUN_LEDGER_TABLE: "another-table" })).toThrow();
  });

  it("does not issue when ECS metadata differs", async () => {
    const issue = vi.fn(async (_config: unknown, _candidateId: string, _runId: string) => {});
    await expect(runTrustedOwnerMaterialTask(env, {
      metadataFetch: vi.fn(async (target: string) => metadataResponse(target,
        { Cluster: clusterArn.replace("reviewed", "other") })) as typeof fetch,
      signCapture: vi.fn(async () => "signature"), issue,
    })).rejects.toThrow();
    expect(issue).not.toHaveBeenCalled();
  });

  it("does not fetch a reusable key when the signer denies", async () => {
    const issue = vi.fn(async (_config: unknown, _candidateId: string, _runId: string) => {});
    await runTrustedOwnerMaterialTask(env, {
      metadataFetch: vi.fn(async (target: string) => metadataResponse(target)) as typeof fetch,
      signCapture: vi.fn(async () => { throw new Error("denied"); }),
      issue,
    });
    const passedConfig = issue.mock.calls[0]?.[0] as unknown as { signCapture: (payload: unknown) => Promise<string> };
    await expect(passedConfig.signCapture({})).rejects.toThrow("denied");
  });
});

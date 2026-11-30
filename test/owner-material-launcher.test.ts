import { describe, expect, it, vi } from "vitest";
import { DescribeTasksCommand, RunTaskCommand } from "@aws-sdk/client-ecs";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoOwnerReadLaunchStore, launchOwnerReadTask, stopOwnerReadTask,
  type OwnerReadLaunchConfig, type OwnerReadLaunchScope }
  from "../src/cloud/owner-read-launcher.js";
import { ownerMaterialLaunchConfigFromEnv }
  from "../src/cloud/aws-owner-material-launcher-lambda.js";

const scope: OwnerReadLaunchScope = {
  candidateId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  leaseToken: "33333333-3333-4333-8333-333333333333",
  jobKey: `JOB#${"a".repeat(64)}`,
  leadId: "44444444-4444-4444-8444-444444444444", consentVersion: 1,
};
const config: OwnerReadLaunchConfig = {
  enabled: true, ledgerTable: "openapply-staging-run-ledger",
  clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/openapply-staging-owner-material",
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/owner-material:2",
  taskRoleArn: "arn:aws:iam::123456789012:role/owner-material",
  browserTaskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/browser:5",
  subnetId: "subnet-a1b2", securityGroupId: "sg-a1b2",
  privateReadBaseUrl: "https://abcdefghij-vpce-a1b2.execute-api.us-east-1.amazonaws.com/staging",
  privateEndpointId: "vpce-a1b2", region: "us-east-1", containerName: "owner-material",
  material: {
    privateBrokerBaseUrl: "https://klmnopqrst-vpce-c3d4.execute-api.us-east-1.amazonaws.com/staging",
    privateBrokerEndpointId: "vpce-c3d4",
    signingSecretArn: "arn:aws:secretsmanager:us-east-1:123456789012:secret:openapply/staging/owner-material/test-abcdef",
    ownerAttesterId: "reviewed", ownerPublicKeysBase64: "eyJ4IjoieSJ9",
    reviewerPublicKeysBase64: "eyJ4IjoieSJ9", entitlementTable: "entitlements",
    artifactBucket: "artifacts", artifactKmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  },
};

describe("disabled owner material launcher boundary", () => {
  it("requires explicit enablement and distinct private endpoint configuration", () => {
    const env: NodeJS.ProcessEnv = {
      AWS_REGION: config.region,
      OWNER_MATERIAL_CLUSTER_ARN: config.clusterArn,
      OWNER_MATERIAL_TASK_DEFINITION_ARN: config.taskDefinitionArn,
      OWNER_MATERIAL_TASK_ROLE_ARN: config.taskRoleArn,
      REVIEWED_BROWSER_TASK_DEFINITION_ARN: config.browserTaskDefinitionArn,
      OWNER_MATERIAL_SUBNET_ID: config.subnetId,
      OWNER_MATERIAL_SECURITY_GROUP_ID: config.securityGroupId,
      OWNER_MATERIAL_PRIVATE_READ_BASE_URL: config.privateReadBaseUrl,
      OWNER_MATERIAL_PRIVATE_READ_ENDPOINT_ID: config.privateEndpointId,
      OWNER_MATERIAL_PRIVATE_BROKER_BASE_URL: config.material!.privateBrokerBaseUrl,
      OWNER_MATERIAL_PRIVATE_BROKER_ENDPOINT_ID: config.material!.privateBrokerEndpointId,
      OWNER_MATERIAL_SIGNING_SECRET_ARN: config.material!.signingSecretArn,
      OWNER_MATERIAL_ATTESTER_ID: config.material!.ownerAttesterId,
      OWNER_MATERIAL_PUBLIC_KEYS_BASE64: config.material!.ownerPublicKeysBase64,
      OWNER_MATERIAL_REVIEWER_PUBLIC_KEYS_BASE64: config.material!.reviewerPublicKeysBase64,
      OWNER_MATERIAL_ARTIFACT_BUCKET: config.material!.artifactBucket,
      OWNER_MATERIAL_ARTIFACT_KMS_KEY_ARN: config.material!.artifactKmsKeyArn,
      ENTITLEMENT_TABLE_NAME: config.material!.entitlementTable,
    };
    expect(ownerMaterialLaunchConfigFromEnv(env).enabled).toBe(false);
    expect(ownerMaterialLaunchConfigFromEnv({ ...env,
      OWNER_MATERIAL_LAUNCH_ENABLED: "true" }).material?.privateBrokerEndpointId)
      .toBe(config.material!.privateBrokerEndpointId);
    expect(() => ownerMaterialLaunchConfigFromEnv({ ...env,
      OWNER_MATERIAL_PRIVATE_BROKER_BASE_URL: undefined })).toThrow();
  });

  it("reserves the material purpose and passes only scoped task configuration to ECS", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetCommand) {
        const key = command.input.Key as { pk: string; sk: string };
        return { Item: rows.get(`${key.pk}/${key.sk}`) };
      }
      if (command instanceof TransactWriteCommand) {
        const intentCheck = command.input.TransactItems?.find(item =>
          item.ConditionCheck?.Key?.sk === scope.jobKey)?.ConditionCheck;
        expect(intentCheck?.ConditionExpression).toContain("#state=:intent");
        expect(intentCheck?.ConditionExpression).toContain("ownerToken=:lease");
        expect(intentCheck?.ConditionExpression).toContain("attribute_not_exists(receiptSha256)");
        expect(intentCheck?.ExpressionAttributeValues?.[":intent"]).toBe("submit_intent");
        for (const item of command.input.TransactItems ?? []) {
          if (item.Put?.Item) {
            const row = item.Put.Item as { pk: string; sk: string };
            rows.set(`${row.pk}/${row.sk}`, row);
          }
        }
        return {};
      }
      throw new Error("Unexpected Dynamo command");
    });
    const store = new DynamoOwnerReadLaunchStore({ send } as never,
      "openapply-staging-run-ledger", "provider-material");
    const ecs = { send: vi.fn(async (command: unknown) => {
      expect(command).toBeInstanceOf(RunTaskCommand);
      const input = (command as RunTaskCommand).input;
      expect(input.taskDefinition).toBe(config.taskDefinitionArn);
      expect(input.overrides?.taskRoleArn).toBe(config.taskRoleArn);
      expect(input.networkConfiguration?.awsvpcConfiguration?.assignPublicIp).toBe("DISABLED");
      const environment = new Map(input.overrides?.containerOverrides?.[0]?.environment
        ?.map(item => [item.name, item.value]));
      expect(input.overrides?.containerOverrides?.[0]?.name).toBe("owner-material");
      expect(environment.get("OPENAPPLY_CANDIDATE_ID")).toBe(scope.candidateId);
      expect(environment.get("OPENAPPLY_RUN_ID")).toBe(scope.runId);
      expect(environment.get("OPENAPPLY_PRIVATE_BROKER_BASE_URL"))
        .toBe(config.material?.privateBrokerBaseUrl);
      expect(environment.get("OPENAPPLY_OWNER_SIGNING_SECRET_ARN"))
        .toBe(config.material?.signingSecretArn);
      expect(environment.has("OPENAPPLY_OWNER_PRIVATE_KEY")).toBe(false);
      return { failures: [{ reason: "fictional ECS failure" }] };
    }) };
    await expect(launchOwnerReadTask(scope, config,
      { store, ecs: ecs as never, authorize: async () => true }, 1_800_000_000))
      .rejects.toThrow("needs reconciliation");
    expect(rows.get(`CANDIDATE#${scope.candidateId}/OWNER_TASK#${scope.runId}`)?.purpose)
      .toBe("provider-material");
    expect(rows.get("LAUNCHER#staging/OWNER_READ_SLOT#0")?.purpose)
      .toBe("provider-material");
  });

  it("rejects disabled, wrong broker endpoint, and a read-mode store", async () => {
    const ecs = { send: vi.fn() };
    const store = new DynamoOwnerReadLaunchStore({ send: vi.fn() } as never,
      "openapply-staging-run-ledger", "provider-material");
    for (const input of [{ ...config, enabled: false },
      { ...config, clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/openapply-staging-browser" },
      { ...config, material: { ...config.material!, privateBrokerBaseUrl: config.privateReadBaseUrl } }]) {
      await expect(launchOwnerReadTask(scope, input, { store,
        ecs: ecs as never, authorize: async () => true })).rejects.toThrow();
    }
    expect(ecs.send).not.toHaveBeenCalled();
    const readStore = new DynamoOwnerReadLaunchStore({ send: vi.fn(async () => ({ Item: undefined })) } as never);
    await expect(readStore.reserve(scope, config, 1_800_000_000)).rejects.toThrow("purpose differs");
  });

  it("can stop the exact old task after public-key rotation", async () => {
    const { createHash } = await import("node:crypto");
    const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/openapply-staging-owner-material/${"a".repeat(32)}`;
    const row = { pk: `CANDIDATE#${scope.candidateId}`, sk: `OWNER_TASK#${scope.runId}`,
      candidateId: scope.candidateId, runId: scope.runId, purpose: "provider-material",
      leaseToken: scope.leaseToken, jobKey: scope.jobKey, leadId: scope.leadId,
      consentVersion: scope.consentVersion, state: "started",
      taskDefinitionArn: config.taskDefinitionArn, taskRoleArn: config.taskRoleArn,
      clientToken: createHash("sha256").update(`owner-material:${scope.candidateId}:${scope.runId}`).digest("hex"),
      configHash: "a".repeat(64), reservedAt: 1_800_000_000,
      expiresAt: 1_800_000_600, taskArn };
    const markStopped = vi.fn(async () => {});
    const store = { read: vi.fn(async () => row), markStopped } as unknown as DynamoOwnerReadLaunchStore;
    const ecs = { send: vi.fn(async (command: unknown) => {
      expect(command).toBeInstanceOf(DescribeTasksCommand);
      expect((command as DescribeTasksCommand).input.tasks).toEqual([taskArn]);
      return { tasks: [{ taskArn, lastStatus: "STOPPED" }] };
    }) };
    const rotated = { ...config, material: {
      ...config.material!, ownerPublicKeysBase64: "eyJ6IjoieSJ9" } };
    expect(await stopOwnerReadTask(scope, rotated, { store, ecs: ecs as never },
      1_800_000_100)).toBe("stopped");
    expect(markStopped).toHaveBeenCalledOnce();
  });
});

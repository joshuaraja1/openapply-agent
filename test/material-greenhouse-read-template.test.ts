import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const template = readFileSync(new URL("../deploy/aws/trusted-greenhouse-read-staging.yaml",
  import.meta.url), "utf8");
const signedClient = readFileSync(new URL("../src/cloud/signed-private-greenhouse-read-client.ts",
  import.meta.url), "utf8");

describe("disabled material task Greenhouse read authorization", () => {
  it("defaults off and pins the additional task identity and API methods", () => {
    expect(template).toContain("EnableMaterialOwnerRead:\n    Type: String\n    Default: 'false'");
    expect(template).toContain("MaterialReadEnabled: !And");
    expect(template).toContain("AllowedPattern: '^$|^arn:aws[a-z-]*:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_-]+$'");
    expect(template).toContain("MATERIAL_TASK_ROLE_ARN: !If [MaterialReadEnabled");
    expect(template).toContain("MATERIAL_TASK_DEFINITION_ARN: !If [MaterialReadEnabled");
    expect(template).toContain("MATERIAL_CLUSTER_ARN: !If [MaterialReadEnabled");
    expect(template).toContain("cluster/openapply-staging-owner-material$'");
    expect(template).toContain("Condition: MaterialReadEnabled");
    expect(template).toContain("/staging/GET/greenhouse/*/*");
    expect(template).toContain("/staging/HEAD/greenhouse/*/*");
    expect(template).not.toContain("/staging/POST/greenhouse/*/*");
  });

  it("requires the signed lease header, not a query token", () => {
    expect(template).toContain("method.request.header.x-openapply-lease-token: true");
    expect(template).not.toContain("method.request.querystring.leaseToken");
    expect(signedClient).toContain('"x-openapply-lease-token": leaseToken');
    expect(template).toContain("ReadDeploymentLeaseHeaderV2:");
    expect(template).toContain("ReadDeploymentMaterialV1:");
    expect(template).toContain("DependsOn: [PrivateApi, ReadGet, ReadHead]");
    expect(template).toContain("DeploymentId: !If [MaterialReadEnabled, !Ref ReadDeploymentMaterialV1,");
  });
});

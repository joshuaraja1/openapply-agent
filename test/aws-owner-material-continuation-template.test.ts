import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const broker = readFileSync(new URL("../deploy/aws/artifact-credential-broker.yaml",
  import.meta.url), "utf8");
const reviewed = readFileSync(new URL("../deploy/aws/reviewed-greenhouse-task-staging.yaml",
  import.meta.url), "utf8");
const launcher = readFileSync(new URL("../deploy/aws/owner-material-launcher-staging.yaml",
  import.meta.url), "utf8");

describe("disabled AWS owner-material queue continuation", () => {
  it("keeps only the broker permitted to invoke the exact launcher", () => {
    expect(broker).toContain("EnableOwnerMaterialContinuation:\n    Type: String\n    Default: 'false'");
    expect(broker).toContain("Resource: !Sub 'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:openapply-staging-owner-material-launcher'");
    expect(broker).toContain("OWNER_MATERIAL_LAUNCHER_ARN: !Sub 'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:openapply-staging-owner-material-launcher'");
    expect(broker).not.toContain("  OwnerMaterialLauncherArn:");
    expect(broker).toContain("OwnerMaterialContinuationEnabled: !Equals");
    expect(broker).toContain("OWNER_MATERIAL_CONTINUATION_ENABLED: !Ref EnableOwnerMaterialContinuation");
    expect(launcher).toContain("FunctionName: openapply-staging-owner-material-launcher");
    const browserRole = reviewed.split("  ReviewedGreenhouseTaskRole:")[1]
      ?.split("  ReviewedGreenhouseTask:")[0];
    expect(browserRole).toContain("Resource: !Ref ArtifactBrokerArn");
    expect(browserRole).not.toContain("OwnerMaterialLauncherArn");
    expect(browserRole).not.toMatch(/dynamodb:|s3:|kms:|ecs:RunTask/);
    expect(reviewed).toContain("OPENAPPLY_SUBMISSION_MODE, Value: disabled");
  });
});

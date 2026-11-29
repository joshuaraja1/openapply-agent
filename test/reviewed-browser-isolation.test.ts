import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { reviewedNetworkFromEnv } from "../src/cloud/aws-fargate-launcher-lambda.js";

describe("reviewed browser isolation", () => {
  it("does not select a reviewed network with missing launcher inputs", () => {
    expect(() => reviewedNetworkFromEnv({})).toThrow("Reviewed isolated network unavailable");
    expect(() => reviewedNetworkFromEnv({ REVIEWED_PRIVATE_SUBNET_IDS: "subnet-a" }))
      .toThrow("Reviewed isolated network unavailable");
  });

  it("keeps the staging template disabled and without internet egress", () => {
    const template = readFileSync(new URL("../deploy/aws/reviewed-browser-isolation-staging.yaml",
      import.meta.url), "utf8");
    expect(template).toContain("Default: 'false'");
    expect(template).toContain("SecurityGroupEgress:");
    expect(template).toContain("DestinationSecurityGroupId:");
    expect(template).toContain("DestinationPrefixListId:");
    expect(template).toContain("EcrLayerPullOnly");
    expect(template).toContain("s3:GetObject");
    expect(template).toContain("prod-${AWS::Region}-starport-layer-bucket/*");
    expect(template).not.toContain("s3:PutObject");
    expect(template).not.toMatch(/NatGateway|InternetGateway|DestinationCidrBlock:\s*(?:0\.0\.0\.0\/0|::\/0)|CidrIp:\s*0\.0\.0\.0\/0/);
  });
});

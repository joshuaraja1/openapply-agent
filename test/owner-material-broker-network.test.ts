import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const template = readFileSync(new URL("../deploy/aws/owner-material-broker-network-staging.yaml",
  import.meta.url), "utf8");

function resource(name: string): string {
  const start = template.indexOf(`  ${name}:\n`, template.indexOf("Resources:\n"));
  if (start < 0) throw new Error(`Missing resource ${name}`);
  const tail = template.slice(start + 3);
  const relative = tail.search(/\n  [A-Za-z][A-Za-z0-9]*:\n/);
  return template.slice(start, relative < 0 ? undefined : start + 3 + relative);
}

describe("disabled owner-material broker network", () => {
  it("creates no resources by default and has no internet route or public IP", () => {
    expect(template).toContain("EnableOwnerMaterialBrokerNetwork:\n    Type: String\n    Default: 'false'");
    for (const name of ["BrokerSubnet", "BrokerRouteTable", "BrokerRouteAssociation",
      "BrokerSecurityGroup", "DataEndpointSecurityGroup", "ArtifactS3Endpoint",
      "LedgerDynamoDbEndpoint", "ArtifactKmsEndpoint", "SigningSecretsEndpoint"]) {
      expect(resource(name)).toContain("Condition: Enabled");
    }
    expect(resource("BrokerSubnet")).toContain("MapPublicIpOnLaunch: false");
    expect(template).not.toMatch(/AWS::EC2::Route\b|AWS::EC2::NatGateway|AWS::EC2::InternetGateway/);
    expect(template).not.toContain("0.0.0.0/0");
  });

  it("routes data through named gateway and interface endpoints only", () => {
    expect(resource("ArtifactS3Endpoint")).toContain("RouteTableIds: [!Ref BrokerRouteTable]");
    expect(resource("ArtifactS3Endpoint")).toContain("s3:::${ArtifactBucketName}/candidates/*");
    expect(resource("LedgerDynamoDbEndpoint")).toContain("RouteTableIds: [!Ref BrokerRouteTable]");
    expect(resource("LedgerDynamoDbEndpoint")).toContain("table/${RunLedgerTableName}");
    expect(resource("LedgerDynamoDbEndpoint")).toContain("table/${EntitlementTableName}");
    expect(resource("LedgerDynamoDbEndpoint")).not.toContain("dynamodb:TransactWriteItems");
    expect(resource("LedgerDynamoDbEndpoint")).toContain("dynamodb:PutItem");
    expect(resource("LedgerDynamoDbEndpoint")).toContain("dynamodb:UpdateItem");
    expect(resource("LedgerDynamoDbEndpoint")).toContain("dynamodb:ConditionCheckItem");
    expect(resource("LedgerDynamoDbEndpoint")).toContain("dynamodb:DescribeEndpoints");
    expect(resource("ArtifactKmsEndpoint")).toContain("Resource: !Ref ArtifactKmsKeyArn");
    expect(resource("SigningSecretsEndpoint")).toContain("Resource: !Ref SigningSecretArn");
    expect(resource("ArtifactKmsEndpoint")).toContain("PrivateDnsEnabled: false");
    expect(resource("SigningSecretsEndpoint")).toContain("PrivateDnsEnabled: false");
    expect(template).toContain("BrokerKmsEndpointUrl:");
    expect(template).toContain("BrokerSecretsEndpointUrl:");
    expect(template).toContain("!Select [0, !GetAtt ArtifactKmsEndpoint.DnsEntries]");
    expect(template).toContain("!Select [0, !GetAtt SigningSecretsEndpoint.DnsEntries]");
    const egress = resource("BrokerSecurityGroup");
    expect(egress).toContain("DestinationSecurityGroupId: !GetAtt DataEndpointSecurityGroup.GroupId");
    expect(egress).toContain("DestinationPrefixListId: !Ref S3PrefixListId");
    expect(egress).toContain("DestinationPrefixListId: !Ref DynamoDbPrefixListId");
    expect(egress).not.toContain("CidrIp: 0.0.0.0/0");
    expect(resource("DataEndpointIngress"))
      .toContain("SourceSecurityGroupId: !GetAtt BrokerSecurityGroup.GroupId");
  });
});

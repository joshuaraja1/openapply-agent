import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const template = readFileSync(new URL("../deploy/aws/owner-material-broker-staging.yaml",
  import.meta.url), "utf8");

function resource(name: string): string {
  const start = template.indexOf(`  ${name}:\n`);
  if (start < 0) throw new Error(`Missing resource ${name}`);
  const tail = template.slice(start + 3);
  const relative = tail.search(/\n  [A-Za-z][A-Za-z0-9]*:\n/);
  const next = relative < 0 ? -1 : start + 3 + relative;
  return template.slice(start, next < 0 ? undefined : next);
}

describe("disabled owner-material broker infrastructure skeleton", () => {
  it("defaults off and requires immutable image and versioned code parameters", () => {
    expect(template).toContain("EnableOwnerMaterialBroker:\n    Type: String\n    Default: 'false'");
    expect(template).toContain("AllowedPattern: '^$|^sha256:[a-f0-9]{64}$'");
    expect(resource("MaterialTask")).toContain("${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/openapply-staging-browser@${ReviewedImageDigest}");
    expect(template).toContain("LambdaCodeObjectVersion");
    expect(template).toContain("BROKER_KMS_ENDPOINT_URL: !Ref BrokerKmsEndpointUrl");
    expect(template).toContain("BROKER_SECRETS_ENDPOINT_URL: !Ref BrokerSecretsEndpointUrl");
    expect(template).not.toContain("ReviewedLambdaZipSha256");
    expect(template).toContain("RuleCondition: !Equals [!Ref EnableOwnerMaterialBroker, 'true']");
    expect(template).toContain("OWNER_PUBLIC_KEY_PEM_BASE64: !Ref OwnerPublicKeyPemBase64");
    expect(template).toContain("OPENAPPLY_OWNER_MATERIAL_BROKER_ENABLED: '1'");
    expect(template).not.toContain("OPENAPPLY_SUBMISSION_MODE, Value: enabled");
    expect(template).not.toContain("ReviewedClusterArn");
    expect(resource("BrokerLambda")).not.toMatch(/^\s+AWS_REGION:/m);
  });

  it("keeps task role isolated from data stores and secret; broker owns exact grants", () => {
    const taskRole = resource("MaterialTaskRole");
    const taskPolicy = resource("MaterialTaskInvokePolicy");
    const brokerRole = resource("BrokerRole");
    expect(taskRole).not.toMatch(/dynamodb:|s3:|kms:|secretsmanager:|lambda:InvokeFunction/);
    expect(taskPolicy).toContain("Action: execute-api:Invoke");
    expect(taskPolicy).toContain("/staging/POST/owner-material/sign/*/*");
    expect(taskPolicy).toContain("/staging/POST/owner-material/operation/*/*");
    expect(taskPolicy).toContain("${ReviewedReadApiId}/staging/GET/greenhouse/*/*");
    expect(taskPolicy).toContain("${ReviewedReadApiId}/staging/HEAD/greenhouse/*/*");
    expect(brokerRole).toContain("Resource: !Ref SigningSecretArn");
    expect(brokerRole).toContain("Resource: !Ref ArtifactKmsKeyArn");
    expect(brokerRole).toContain("Action: dynamodb:DescribeEndpoints");
    expect(brokerRole).toContain("/${RunLedgerTableName}");
    expect(brokerRole).toContain("dynamodb:ConditionCheckItem");
    expect(brokerRole).not.toContain("dynamodb:TransactWriteItems");
    expect(brokerRole).toContain("dynamodb:EnclosingOperation: [TransactWriteItems]");
    expect(brokerRole).toContain("/candidates/*/runs/*/provider-inputs/*");
    expect(brokerRole).toContain("/candidates/*/runs/*/verified-job-pdfs/*");
    expect(template).not.toMatch(/ecs:RunTask|iam:PassRole|s3:DeleteObject|s3:ListBucket/);
  });

  it("uses private IAM API routes with no body tracing and no public task IP", () => {
    expect(resource("MaterialCluster")).toContain("ClusterName: openapply-staging-owner-material");
    expect(template).toContain("MATERIAL_CLUSTER_ARN: !GetAtt MaterialCluster.Arn");
    expect(resource("PrivateApi")).toContain("Types: [PRIVATE]");
    expect(resource("PrivateApi")).toContain("VpcEndpointIds: [!Ref PrivateApiEndpoint]");
    expect(resource("PrivateApiEndpoint")).toContain("PrivateDnsEnabled: false");
    expect(resource("SignPost")).toContain("AuthorizationType: AWS_IAM");
    expect(resource("SignResource")).toContain("PathPart: sign");
    expect(template).not.toContain("PathPart: authorize");
    expect(template).not.toContain("/owner-material/authorize/");
    expect(resource("OperationPost")).toContain("AuthorizationType: AWS_IAM");
    expect(resource("BrokerStage")).toContain("DataTraceEnabled: false");
    expect(resource("MaterialTask")).toContain("ReadonlyRootFilesystem: true");
    expect(resource("MaterialTask")).toContain("Name: work-init");
    expect(resource("MaterialTask")).toContain("chown 10001:10001 /work && chmod 0700 /work");
    expect(resource("MaterialTask")).toContain("Drop: [AUDIT_WRITE, DAC_OVERRIDE");
    expect(resource("MaterialTask")).toContain("MKNOD, NET_BIND_SERVICE, NET_RAW");
    expect(resource("MaterialTask")).toContain("ContainerName: work-init, Condition: SUCCESS");
    expect(resource("MaterialTask")).toContain("User: '10001:10001'");
    expect(resource("MaterialTask")).toContain("OPENAPPLY_SUBMISSION_MODE, Value: disabled");
    expect(resource("MaterialTaskSecurityGroup")).toContain("SecurityGroupEgress:");
    expect(resource("MaterialTaskToBootstrapEgress"))
      .toContain("DestinationSecurityGroupId: !Ref BootstrapEndpointSecurityGroupId");
    expect(resource("MaterialTaskToS3LayerEgress"))
      .toContain("DestinationPrefixListId: !Ref S3PrefixListId");
    expect(resource("MaterialTaskToApiEgress"))
      .toContain("GroupId: !GetAtt MaterialTaskSecurityGroup.GroupId");
    expect(resource("MaterialTaskToReadApiEgress"))
      .toContain("DestinationSecurityGroupId: !Ref ReviewedReadEndpointSecurityGroupId");
    expect(resource("ReadApiFromMaterialTask"))
      .toContain("SourceSecurityGroupId: !GetAtt MaterialTaskSecurityGroup.GroupId");
    expect(resource("MaterialTask")).toContain("OPENAPPLY_PRIVATE_BROKER_BASE_URL");
    expect(resource("MaterialTask")).toContain("OPENAPPLY_PRIVATE_READ_BASE_URL");
    expect(template).not.toContain("AssignPublicIp: ENABLED");
  });
});

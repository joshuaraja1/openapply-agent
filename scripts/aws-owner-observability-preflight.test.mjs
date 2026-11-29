import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertOwnerObservability } from "./aws-owner-observability-preflight.mjs";

const region = "us-east-1";
const accountId = "123456789012";
const vpcId = "vpc-dedicated";
const subnetId = "subnet-owner";
const dnsName = "/openapply/staging/synthetic-owner/dns-test";
const flowName = "/openapply/staging/synthetic-owner/flow-test";
const arn = name => `arn:aws:logs:${region}:${accountId}:log-group:${name}:*`;
const roleArn = `arn:aws:iam::${accountId}:role/flow-role`;
function fixture() {
  const Outputs = Object.entries({ OwnerVpcId: vpcId, OwnerPrivateSubnetId: subnetId,
    DnsQueryLogGroupName: dnsName, DnsQueryLogGroupArn: arn(dnsName),
    FlowLogGroupName: flowName, FlowLogGroupArn: arn(flowName),
    ResolverQueryLogConfigId: "rqlc-owned", ResolverQueryLogAssociationId: "rqlca-owned",
    FlowLogId: "fl-owned" }).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }));
  return {
    region, accountId,
    stack: { StackStatus: "CREATE_COMPLETE", Outputs },
    boundary: { StackStatus: "CREATE_COMPLETE", Outputs: Outputs.slice(0, 2) },
    resources: { StackResources: [
      ["OwnerDnsQueryLogGroup", "AWS::Logs::LogGroup"],
      ["OwnerVpcFlowLogGroup", "AWS::Logs::LogGroup"],
      ["OwnerResolverQueryLogConfig", "AWS::Route53Resolver::ResolverQueryLoggingConfig"],
      ["OwnerResolverQueryLogAssociation", "AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation"],
      ["OwnerFlowLogDeliveryRole", "AWS::IAM::Role"],
      ["OwnerPrivateSubnetFlowLog", "AWS::EC2::FlowLog"],
    ].map(([LogicalResourceId, ResourceType]) => ({ LogicalResourceId, ResourceType,
      PhysicalResourceId: ({ OwnerDnsQueryLogGroup: dnsName, OwnerVpcFlowLogGroup: flowName,
        OwnerResolverQueryLogConfig: "rqlc-owned", OwnerResolverQueryLogAssociation: "rqlca-owned",
        OwnerFlowLogDeliveryRole: "flow-role", OwnerPrivateSubnetFlowLog: "fl-owned" })[LogicalResourceId],
      ResourceStatus: "CREATE_COMPLETE" })) },
    query: { ResolverQueryLogConfig: { Id: "rqlc-owned", OwnerId: accountId, Status: "CREATED",
      DestinationArn: arn(dnsName).replace(/:\*$/, "") } },
    association: { ResolverQueryLogConfigAssociation: { Id: "rqlca-owned",
      ResolverQueryLogConfigId: "rqlc-owned", ResourceId: vpcId, Status: "ACTIVE" } },
    flow: { FlowLogs: [{ FlowLogId: "fl-owned", ResourceId: subnetId,
      LogGroupName: flowName, LogDestinationType: "cloud-watch-logs", TrafficType: "ALL",
      FlowLogStatus: "ACTIVE", DeliverLogsStatus: "SUCCESS", MaxAggregationInterval: 60,
      DeliverLogsPermissionArn: roleArn }] },
    dnsLog: { logGroups: [{ logGroupName: dnsName, arn: arn(dnsName), retentionInDays: 3 }] },
    flowLog: { logGroups: [{ logGroupName: flowName, arn: arn(flowName), retentionInDays: 3 }] },
    role: { Role: { Arn: roleArn, RoleName: "flow-role", AssumeRolePolicyDocument: { Statement: [{ Effect: "Allow",
      Principal: { Service: "vpc-flow-logs.amazonaws.com" }, Action: "sts:AssumeRole",
      Condition: { StringEquals: { "aws:SourceAccount": accountId },
        ArnLike: { "aws:SourceArn": `arn:aws:ec2:${region}:${accountId}:vpc-flow-log/*` } } }] } } },
    rolePolicy: { PolicyDocument: { Statement: [{ Effect: "Allow",
      Action: ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"],
      Resource: arn(flowName) }, { Effect: "Allow", Action: "logs:DescribeLogGroups",
      Resource: "*" }] } },
    inlinePolicies: { PolicyNames: ["owner-flow-log-delivery"] },
    attachedPolicies: { AttachedPolicies: [] },
  };
}

test("accepts only a ready, stack-owned owner VPC logging path", () => {
  assert.deepEqual(assertOwnerObservability(fixture()), { vpcId,
    dnsLogGroup: dnsName, flowLogGroup: flowName });
});
test("rejects a misbound VPC, missing DNS association, or failed flow delivery", () => {
  for (const alter of [
    s => { s.boundary.Outputs[0].OutputValue = "vpc-other"; },
    s => { s.association.ResolverQueryLogConfigAssociation.Status = "FAILED"; },
    s => { s.flow.FlowLogs[0].DeliverLogsStatus = "FAILED"; },
    s => { s.flow.FlowLogs[0].TrafficType = "ACCEPT"; },
    s => { s.flow.FlowLogs[0].ResourceId = "subnet-other"; },
  ]) {
    const s = fixture(); alter(s);
    assert.throws(() => assertOwnerObservability(s));
  }
});
test("rejects longer retention and broader log-writer permissions", () => {
  for (const alter of [
    s => { s.dnsLog.logGroups[0].retentionInDays = 365; },
    s => { s.flowLog.logGroups[0].retentionInDays = 365; },
    s => { s.role.Role.AssumeRolePolicyDocument.Statement[0].Condition = {}; },
    s => { s.rolePolicy.PolicyDocument.Statement[0].Resource = "*"; },
    s => { s.rolePolicy.PolicyDocument.Statement[0].Action.push("logs:DeleteLogGroup"); },
    s => { s.rolePolicy.PolicyDocument.Statement[1].Action = "logs:DeleteLogGroup"; },
    s => { s.inlinePolicies.PolicyNames.push("another-policy"); },
    s => { s.attachedPolicies.AttachedPolicies.push({ PolicyName: "Admin" }); },
  ]) {
    const s = fixture(); alter(s);
    assert.throws(() => assertOwnerObservability(s));
  }
});
test("CloudFormation template remains disabled by default and imports only owned VPC IDs", () => {
  const template = readFileSync(new URL("../deploy/aws/synthetic-owner-observability-staging.yaml",
    import.meta.url), "utf8");
  assert.match(template, /EnableSyntheticOwnerObservability:\n\s+Type: String\n\s+Default: 'false'/);
  assert.match(template, /ResourceId: !ImportValue openapply-staging-owner-vpc-id/);
  assert.match(template, /ResourceId: !ImportValue openapply-staging-owner-private-subnet-id/);
  assert.match(template, /RetentionInDays: 3/g);
  assert.match(template, /Resource: !GetAtt OwnerVpcFlowLogGroup\.Arn/);
  assert.doesNotMatch(template, /OwnerVpcFlowLogGroup\.Arn}:\*/);
  assert.match(template, /aws:SourceArn: !Sub 'arn:\$\{AWS::Partition\}:ec2:\$\{AWS::Region\}:\$\{AWS::AccountId\}:vpc-flow-log\/\*'/);
  assert.doesNotMatch(template, /AWS::EC2::VPC\n/);
});

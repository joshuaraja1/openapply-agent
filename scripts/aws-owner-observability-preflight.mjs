import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const OUTPUT_KEYS = ["OwnerVpcId", "OwnerPrivateSubnetId", "DnsQueryLogGroupName",
  "DnsQueryLogGroupArn", "FlowLogGroupName", "FlowLogGroupArn",
  "ResolverQueryLogConfigId", "ResolverQueryLogAssociationId", "FlowLogId"];
const RESOURCE_TYPES = {
  OwnerDnsQueryLogGroup: "AWS::Logs::LogGroup",
  OwnerVpcFlowLogGroup: "AWS::Logs::LogGroup",
  OwnerResolverQueryLogConfig: "AWS::Route53Resolver::ResolverQueryLoggingConfig",
  OwnerResolverQueryLogAssociation: "AWS::Route53Resolver::ResolverQueryLoggingConfigAssociation",
  OwnerFlowLogDeliveryRole: "AWS::IAM::Role",
  OwnerPrivateSubnetFlowLog: "AWS::EC2::FlowLog",
};
function assert(ok, message) {
  if (!ok) throw new Error(`Owner observability preflight: ${message}`);
}
function outputsOf(stack) {
  return Object.fromEntries((stack?.Outputs ?? []).map(({ OutputKey, OutputValue }) =>
    [OutputKey, OutputValue]));
}

/** Validate observed AWS objects, with no template-only success assumption. */
export function assertOwnerObservability(snapshot) {
  const stack = snapshot.stack;
  const outputs = outputsOf(stack);
  assert(["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(stack?.StackStatus),
    "observability stack is not complete");
  for (const key of OUTPUT_KEYS) assert(typeof outputs[key] === "string" && outputs[key],
    `missing ${key}`);
  assert(snapshot.boundary?.StackStatus === "CREATE_COMPLETE"
    || snapshot.boundary?.StackStatus === "UPDATE_COMPLETE",
  "owner boundary stack is not complete");
  const boundary = outputsOf(snapshot.boundary);
  assert(outputs.OwnerVpcId === boundary.OwnerVpcId
    && outputs.OwnerPrivateSubnetId === boundary.OwnerPrivateSubnetId,
  "VPC or subnet differs from the dedicated owner boundary");
  const resourceRows = snapshot.resources?.StackResources;
  const physicalIds = {
    OwnerDnsQueryLogGroup: outputs.DnsQueryLogGroupName,
    OwnerVpcFlowLogGroup: outputs.FlowLogGroupName,
    OwnerResolverQueryLogConfig: outputs.ResolverQueryLogConfigId,
    OwnerResolverQueryLogAssociation: outputs.ResolverQueryLogAssociationId,
    OwnerFlowLogDeliveryRole: snapshot.role?.Role?.RoleName,
    OwnerPrivateSubnetFlowLog: outputs.FlowLogId,
  };
  assert(Array.isArray(resourceRows) && Object.entries(RESOURCE_TYPES).every(([logical, type]) =>
    resourceRows.some(row => row.LogicalResourceId === logical && row.ResourceType === type
      && physicalIds[logical] && row.PhysicalResourceId === physicalIds[logical]
      && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus))),
  "logging resources are not owned by this stack");
  const query = snapshot.query?.ResolverQueryLogConfig;
  const association = snapshot.association?.ResolverQueryLogConfigAssociation;
  const flow = snapshot.flow?.FlowLogs?.[0];
  const dnsLog = snapshot.dnsLog?.logGroups?.[0];
  const flowLog = snapshot.flowLog?.logGroups?.[0];
  assert(query?.Id === outputs.ResolverQueryLogConfigId && query.OwnerId === snapshot.accountId
    && `${query.DestinationArn}:*` === outputs.DnsQueryLogGroupArn
    && query.Status === "CREATED", "Resolver query logging config is not ready");
  assert(association?.Id === outputs.ResolverQueryLogAssociationId
    && association.ResolverQueryLogConfigId === query.Id
    && association.ResourceId === outputs.OwnerVpcId
    && association.Status === "ACTIVE", "Resolver query logging association is not ready");
  assert(snapshot.flow?.FlowLogs?.length === 1 && flow.FlowLogId === outputs.FlowLogId
    && flow.ResourceId === outputs.OwnerPrivateSubnetId
    && flow.LogGroupName === outputs.FlowLogGroupName
    && flow.LogDestinationType === "cloud-watch-logs"
    && flow.TrafficType === "ALL" && flow.FlowLogStatus === "ACTIVE"
    && flow.DeliverLogsStatus === "SUCCESS"
    && flow.DeliverLogsPermissionArn === snapshot.role?.Role?.Arn
    && flow.MaxAggregationInterval === 60,
  "subnet flow logging is not delivering to the scoped group");
  for (const [name, log, expected] of [
    ["DNS", dnsLog, outputs.DnsQueryLogGroupName],
    ["flow", flowLog, outputs.FlowLogGroupName],
  ]) {
    assert(snapshot[name === "DNS" ? "dnsLog" : "flowLog"]?.logGroups?.length === 1
      && log?.logGroupName === expected && log.retentionInDays === 3
      && log.arn === outputs[`${name === "DNS" ? "DnsQuery" : "Flow"}LogGroupArn`],
    `${name} log group or short retention changed`);
  }
  const trust = snapshot.role?.Role?.AssumeRolePolicyDocument;
  const trustStatement = trust?.Statement?.[0];
  const roleStatements = snapshot.rolePolicy?.PolicyDocument?.Statement;
  const rolePolicy = roleStatements?.[0];
  const describePolicy = roleStatements?.[1];
  const region = snapshot.region;
  const account = snapshot.accountId;
  assert(trust?.Statement?.length === 1 && trustStatement?.Effect === "Allow"
    && trustStatement.Principal?.Service === "vpc-flow-logs.amazonaws.com"
    && trustStatement.Action === "sts:AssumeRole"
    && trustStatement.Condition?.StringEquals?.["aws:SourceAccount"] === account
    && trustStatement.Condition?.ArnLike?.["aws:SourceArn"]
      === `arn:aws:ec2:${region}:${account}:vpc-flow-log/*`,
  "flow delivery role trust broadened");
  assert(roleStatements?.length === 2
    && JSON.stringify(snapshot.inlinePolicies?.PolicyNames) === JSON.stringify(["owner-flow-log-delivery"])
    && snapshot.attachedPolicies?.AttachedPolicies?.length === 0
    && rolePolicy.Effect === "Allow"
    && JSON.stringify([...rolePolicy.Action].sort()) === JSON.stringify([
      "logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"].sort())
    && rolePolicy.Resource === outputs.FlowLogGroupArn,
  "flow delivery role policy broadened");
  assert(describePolicy.Effect === "Allow" && describePolicy.Action === "logs:DescribeLogGroups"
    && describePolicy.Resource === "*", "flow delivery read permission changed");
  return { vpcId: outputs.OwnerVpcId, dnsLogGroup: outputs.DnsQueryLogGroupName,
    flowLogGroup: outputs.FlowLogGroupName };
}

function aws(region, service, operation, ...args) {
  return JSON.parse(execFileSync("aws", [service, operation, "--region", region,
    ...args, "--output", "json", "--no-cli-pager"], { encoding: "utf8",
    timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }));
}
export function readOwnerObservability(stackName, boundaryStackName, region) {
  assert(/^openapply-staging-[a-z0-9-]{1,80}$/.test(stackName), "invalid stack name");
  assert(/^openapply-staging-[a-z0-9-]{1,80}$/.test(boundaryStackName),
    "invalid boundary stack name");
  assert(/^[a-z]{2}-[a-z]+-[0-9]$/.test(region), "invalid region");
  const stack = aws(region, "cloudformation", "describe-stacks", "--stack-name", stackName).Stacks?.[0];
  const boundary = aws(region, "cloudformation", "describe-stacks",
    "--stack-name", boundaryStackName).Stacks?.[0];
  const outputs = outputsOf(stack);
  for (const key of OUTPUT_KEYS) assert(outputs[key], `missing ${key}`);
  const accountId = /^arn:[^:]+:cloudformation:[^:]+:([0-9]{12}):/.exec(stack.StackId)?.[1];
  assert(accountId, "unable to identify AWS account");
  const resources = aws(region, "cloudformation", "describe-stack-resources", "--stack-name", stackName);
  const roleName = resources.StackResources?.find(row => row.LogicalResourceId === "OwnerFlowLogDeliveryRole")?.PhysicalResourceId;
  assert(roleName, "missing owned flow delivery role");
  return { region, accountId, stack, boundary, resources,
    query: aws(region, "route53resolver", "get-resolver-query-log-config",
      "--resolver-query-log-config-id", outputs.ResolverQueryLogConfigId),
    association: aws(region, "route53resolver", "get-resolver-query-log-config-association",
      "--resolver-query-log-config-association-id", outputs.ResolverQueryLogAssociationId),
    flow: aws(region, "ec2", "describe-flow-logs", "--flow-log-ids", outputs.FlowLogId),
    dnsLog: aws(region, "logs", "describe-log-groups", "--log-group-name-prefix",
      outputs.DnsQueryLogGroupName),
    flowLog: aws(region, "logs", "describe-log-groups", "--log-group-name-prefix",
      outputs.FlowLogGroupName),
    role: aws(region, "iam", "get-role", "--role-name", roleName),
    rolePolicy: aws(region, "iam", "get-role-policy", "--role-name", roleName,
      "--policy-name", "owner-flow-log-delivery"),
    inlinePolicies: aws(region, "iam", "list-role-policies", "--role-name", roleName),
    attachedPolicies: aws(region, "iam", "list-attached-role-policies", "--role-name", roleName),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = assertOwnerObservability(readOwnerObservability(
      process.argv[2], process.argv[3], process.argv[4]));
    process.stdout.write(`Owner observability ready: ${result.vpcId}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

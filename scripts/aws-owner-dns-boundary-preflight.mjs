import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const EXPECTED_CIDR = "10.227.0.0/24";
const OUTPUTS = ["OwnerVpcId", "OwnerPrivateSubnetId", "OwnerDnsFirewallRuleGroupId",
  "OwnerDnsFirewallDomainListId", "OwnerDnsFirewallAssociationId"];

function assert(condition, message) {
  if (!condition) throw new Error(`Owner DNS boundary preflight: ${message}`);
}

/** Validate the actual AWS state, not just a CloudFormation template. */
export function assertDedicatedOwnerDnsBoundary(snapshot) {
  const outputs = Object.fromEntries((snapshot.stack?.Outputs ?? [])
    .map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  assert(snapshot.stack?.StackStatus === "CREATE_COMPLETE"
    || snapshot.stack?.StackStatus === "UPDATE_COMPLETE", "stack is not complete");
  for (const key of OUTPUTS) assert(typeof outputs[key] === "string" && outputs[key],
    `missing ${key}`);
  const [vpcId, subnetId, groupId, listId, associationId] = OUTPUTS.map(key => outputs[key]);
  const owned = snapshot.resources?.StackResources;
  const expectedResources = [
    ["OwnerVpc", "AWS::EC2::VPC", vpcId],
    ["OwnerPrivateSubnet", "AWS::EC2::Subnet", subnetId],
    ["OwnerDnsFirewallRuleGroup", "AWS::Route53Resolver::FirewallRuleGroup", groupId],
    ["BlockAllDomains", "AWS::Route53Resolver::FirewallDomainList", listId],
    ["OwnerDnsFirewallAssociation", "AWS::Route53Resolver::FirewallRuleGroupAssociation", associationId],
  ];
  assert(Array.isArray(owned) && expectedResources.every(([logicalId, type, physicalId]) =>
    owned.some(row => row.LogicalResourceId === logicalId && row.ResourceType === type
      && row.PhysicalResourceId === physicalId
      && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus))),
  "boundary resources are not owned by the dedicated stack");
  const vpc = snapshot.vpc?.Vpcs?.[0];
  const subnet = snapshot.subnet?.Subnets?.[0];
  const routes = snapshot.routes?.RouteTables;
  const association = snapshot.association?.FirewallRuleGroupAssociation;
  const rules = snapshot.rules?.FirewallRules;
  const domains = snapshot.domains?.Domains;
  const config = snapshot.config?.FirewallConfig;
  assert(snapshot.vpc?.Vpcs?.length === 1 && vpc.VpcId === vpcId
    && vpc.CidrBlock === EXPECTED_CIDR && vpc.IsDefault === false
    && vpc.Tags?.some(tag => tag.Key === "openapply-isolation"
      && tag.Value === "dedicated-owner-only"), "VPC identity or ownership changed");
  assert(snapshot.subnet?.Subnets?.length === 1 && subnet.SubnetId === subnetId
    && subnet.VpcId === vpcId && subnet.MapPublicIpOnLaunch === false
    && !subnet.Ipv6Native && !(subnet.Ipv6CidrBlockAssociationSet?.length),
  "owner subnet is not private IPv4-only");
  assert(Array.isArray(routes) && routes.length === 1
    && routes[0].VpcId === vpcId
    && routes[0].Associations?.some(item => item.SubnetId === subnetId
      && item.AssociationState?.State === "associated")
    && routes[0].Routes?.length === 1
    && routes[0].Routes[0].DestinationCidrBlock === EXPECTED_CIDR
    && routes[0].Routes[0].GatewayId === "local"
    && routes[0].Routes[0].State === "active", "owner subnet has an external route");
  assert(association?.Id === associationId && association.VpcId === vpcId
    && association.FirewallRuleGroupId === groupId
    && association.Priority === 100 && association.Status === "COMPLETE",
  "DNS Firewall association is absent or changed");
  const allAssociations = snapshot.allAssociations?.FirewallRuleGroupAssociations;
  assert(Array.isArray(allAssociations) && allAssociations.length === 1
    && allAssociations[0].Id === associationId
    && allAssociations[0].VpcId === vpcId
    && allAssociations[0].FirewallRuleGroupId === groupId
    && allAssociations[0].Priority === 100
    && allAssociations[0].Status === "COMPLETE",
  "dedicated VPC has an extra or changing DNS Firewall association");
  const profiles = snapshot.profileAssociations?.ProfileAssociations;
  assert(Array.isArray(profiles) && profiles.length === 0,
    "dedicated VPC has a Route 53 Profile association");
  assert(config?.ResourceId === vpcId && config.FirewallFailOpen === "DISABLED",
    "DNS Firewall is not explicitly fail-closed");
  assert(Array.isArray(rules) && rules.length === 1
    && rules[0].FirewallRuleGroupId === groupId
    && rules[0].FirewallDomainListId === listId
    && rules[0].Action === "BLOCK" && rules[0].BlockResponse === "NODATA"
    && rules[0].Priority === 100, "DNS Firewall is not block-all");
  assert(Array.isArray(domains) && domains.length === 1 && domains[0] === "*",
    "DNS Firewall wildcard changed");
  return { vpcId, subnetId, groupId, associationId };
}

function aws(region, service, operation, ...args) {
  return JSON.parse(execFileSync("aws", [service, operation, "--region", region,
    ...args, "--output", "json", "--no-cli-pager"], { encoding: "utf8",
    timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }));
}

export function readDedicatedOwnerDnsBoundary(stackName, region) {
  assert(/^openapply-staging-[a-z0-9-]{1,80}$/.test(stackName), "invalid stack name");
  assert(/^[a-z]{2}-[a-z]+-[0-9]$/.test(region), "invalid AWS region");
  const stack = aws(region, "cloudformation", "describe-stacks", "--stack-name", stackName).Stacks?.[0];
  const outputs = Object.fromEntries((stack?.Outputs ?? [])
    .map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  for (const key of OUTPUTS) assert(typeof outputs[key] === "string" && outputs[key],
    `missing ${key}`);
  const vpcId = outputs.OwnerVpcId;
  const subnetId = outputs.OwnerPrivateSubnetId;
  return { stack,
    resources: aws(region, "cloudformation", "describe-stack-resources", "--stack-name", stackName),
    vpc: aws(region, "ec2", "describe-vpcs", "--vpc-ids", vpcId),
    subnet: aws(region, "ec2", "describe-subnets", "--subnet-ids", subnetId),
    routes: aws(region, "ec2", "describe-route-tables", "--filters",
      `Name=association.subnet-id,Values=${subnetId}`),
    association: aws(region, "route53resolver", "get-firewall-rule-group-association",
      "--firewall-rule-group-association-id", outputs.OwnerDnsFirewallAssociationId),
    allAssociations: aws(region, "route53resolver", "list-firewall-rule-group-associations",
      "--vpc-id", vpcId),
    profileAssociations: aws(region, "route53profiles", "list-profile-associations",
      "--resource-id", vpcId),
    rules: aws(region, "route53resolver", "list-firewall-rules",
      "--firewall-rule-group-id", outputs.OwnerDnsFirewallRuleGroupId),
    domains: aws(region, "route53resolver", "list-firewall-domains",
      "--firewall-domain-list-id", outputs.OwnerDnsFirewallDomainListId),
    config: aws(region, "route53resolver", "get-firewall-config", "--resource-id", vpcId),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stackName = process.argv[2];
  const region = process.argv[3];
  try {
    const result = assertDedicatedOwnerDnsBoundary(readDedicatedOwnerDnsBoundary(stackName, region));
    process.stdout.write(`Dedicated owner DNS boundary verified: ${result.vpcId}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

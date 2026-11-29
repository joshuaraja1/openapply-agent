import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const EXPECTED_CIDR = "10.227.0.0/24";
const OUTPUTS = ["OwnerVpcId", "OwnerPrivateSubnetId", "OwnerDnsFirewallRuleGroupId",
  "OwnerDnsFirewallDomainListId", "OwnerDnsFirewallAssociationId", "OwnerPrivateServiceDomainListId"];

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
  const [vpcId, subnetId, groupId, listId, associationId, allowListId] = OUTPUTS.map(key => outputs[key]);
  const owned = snapshot.resources?.StackResources;
  const expectedResources = [
    ["OwnerVpc", "AWS::EC2::VPC", vpcId],
    ["OwnerPrivateSubnet", "AWS::EC2::Subnet", subnetId],
    ["OwnerDnsFirewallRuleGroup", "AWS::Route53Resolver::FirewallRuleGroup", groupId],
    ["BlockAllDomains", "AWS::Route53Resolver::FirewallDomainList", listId],
    ["PrivateServiceDomains", "AWS::Route53Resolver::FirewallDomainList", allowListId],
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
  const allowed = snapshot.allowed?.Domains;
  const config = snapshot.config?.FirewallConfig;
  assert(snapshot.vpc?.Vpcs?.length === 1 && vpc.VpcId === vpcId
    && vpc.CidrBlock === EXPECTED_CIDR && vpc.IsDefault === false
    && vpc.Tags?.some(tag => tag.Key === "openapply-isolation"
      && tag.Value === "dedicated-owner-only"), "VPC identity or ownership changed");
  assert(snapshot.subnet?.Subnets?.length === 1 && subnet.SubnetId === subnetId
    && subnet.VpcId === vpcId && subnet.MapPublicIpOnLaunch === false
    && !subnet.Ipv6Native && !(subnet.Ipv6CidrBlockAssociationSet?.length),
  "owner subnet is not private IPv4-only");
  const gateway = snapshot.gateway?.VpcEndpoints?.[0];
  if (snapshot.services) {
    const serviceOutputs = Object.fromEntries((snapshot.services.stack?.Outputs ?? [])
      .map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
    const expected = [
      ["EcrApiEndpoint", "EcrApiEndpointId", `com.amazonaws.${snapshot.region}.ecr.api`],
      ["EcrDkrEndpoint", "EcrDkrEndpointId", `com.amazonaws.${snapshot.region}.ecr.dkr`],
      ["LogsEndpoint", "LogsEndpointId", `com.amazonaws.${snapshot.region}.logs`],
    ];
    assert(["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(snapshot.services.stack?.StackStatus)
      && snapshot.services.stack?.StackId?.includes(`:${snapshot.accountId}:`),
    "private-services stack is not complete in this account");
    const endpointRows = snapshot.services.endpoints?.VpcEndpoints ?? [];
    assert(endpointRows.length === 4 && expected.every(([logical, output, service]) => {
      const id = serviceOutputs[output];
      const row = endpointRows.find(item => item.VpcEndpointId === id);
      return snapshot.services.resources?.StackResources?.some(item =>
        item.LogicalResourceId === logical && item.ResourceType === "AWS::EC2::VPCEndpoint"
          && item.PhysicalResourceId === id)
        && row?.VpcId === vpcId && row.State === "available"
        && row.VpcEndpointType === "Interface" && row.PrivateDnsEnabled === true
        && row.ServiceName === service
        && row.SubnetIds?.length === 1 && row.SubnetIds[0] === subnetId
        && row.Groups?.length === 1 && row.Groups[0].GroupId === serviceOutputs.EndpointSecurityGroupId;
    }), "private interface endpoints are absent or changed");
    assert(serviceOutputs.S3GatewayEndpointId === gateway?.VpcEndpointId
      && serviceOutputs.S3PrefixListId === snapshot.managedPrefixList?.PrefixLists?.[0]?.PrefixListId
      && snapshot.services.resources?.StackResources?.some(item =>
        item.LogicalResourceId === "EcrLayerGatewayEndpoint"
          && item.PhysicalResourceId === gateway.VpcEndpointId),
    "S3 gateway output or prefix list changed");
    const sg = snapshot.services.securityGroup?.SecurityGroups?.[0];
    assert(sg?.GroupId === serviceOutputs.EndpointSecurityGroupId
      && sg.VpcId === vpcId && snapshot.services.securityGroup.SecurityGroups.length === 1
      && snapshot.services.resources?.StackResources?.some(item =>
        item.LogicalResourceId === "EndpointSecurityGroup"
          && item.PhysicalResourceId === sg.GroupId)
      && sg.IpPermissionsEgress?.length === 1
      && sg.IpPermissionsEgress[0].IpProtocol === "-1"
      && sg.IpPermissionsEgress[0].IpRanges?.length === 1
      && sg.IpPermissionsEgress[0].IpRanges[0].CidrIp === "127.0.0.1/32",
    "private endpoint security group changed");
  }
  let gatewayPolicy;
  try { gatewayPolicy = gateway && JSON.parse(gateway.PolicyDocument); } catch { /* reject below */ }
  const gatewayStatements = gatewayPolicy?.Statement;
  const routeList = routes?.[0]?.Routes ?? [];
  const localRoute = routeList.find(route => route.DestinationCidrBlock === EXPECTED_CIDR
    && route.GatewayId === "local" && route.State === "active");
  const gatewayRoute = routeList.find(route => route.DestinationPrefixListId
    && route.GatewayId === gateway?.VpcEndpointId && route.State === "active");
  const managedPrefix = snapshot.managedPrefixList?.PrefixLists?.[0];
  assert(Array.isArray(routes) && routes.length === 1
    && routes[0].VpcId === vpcId
    && routes[0].Associations?.some(item => item.SubnetId === subnetId
      && item.AssociationState?.State === "associated")
    && localRoute && routeList.length === (gateway ? 2 : 1)
    && (!gateway || (gatewayRoute
      && gateway.VpcId === vpcId && gateway.VpcEndpointType === "Gateway"
      && gateway.State === "available"
      && gateway.ServiceName === `com.amazonaws.${snapshot.region}.s3`
      && gateway.RouteTableIds?.includes(routes[0].RouteTableId)
      && managedPrefix?.PrefixListId === gatewayRoute.DestinationPrefixListId
      && managedPrefix.PrefixListName === `com.amazonaws.${snapshot.region}.s3`
      && managedPrefix.OwnerId === "AWS" && managedPrefix.State === "create-complete"
      && gatewayStatements?.length === 1
      && gatewayStatements[0].Effect === "Allow"
      && gatewayStatements[0].Principal === "*"
      && gatewayStatements[0].Action === "s3:GetObject"
      && gatewayStatements[0].Resource
        === `arn:aws:s3:::prod-${snapshot.region}-starport-layer-bucket/*`)),
  "owner subnet has an unapproved route or S3 gateway");
  assert(association?.Id === associationId && association.VpcId === vpcId
    && association.FirewallRuleGroupId === groupId
    && association.Priority === 101 && association.Status === "COMPLETE",
  "DNS Firewall association is absent or changed");
  const allAssociations = snapshot.allAssociations?.FirewallRuleGroupAssociations;
  assert(Array.isArray(allAssociations) && allAssociations.length === 1
    && allAssociations[0].Id === associationId
    && allAssociations[0].VpcId === vpcId
    && allAssociations[0].FirewallRuleGroupId === groupId
    && allAssociations[0].Priority === 101
    && allAssociations[0].Status === "COMPLETE",
  "dedicated VPC has an extra or changing DNS Firewall association");
  const profiles = snapshot.profileAssociations?.ProfileAssociations;
  assert(Array.isArray(profiles) && profiles.length === 0,
    "dedicated VPC has a Route 53 Profile association");
  assert(config?.ResourceId === vpcId && config.FirewallFailOpen === "DISABLED",
    "DNS Firewall is not explicitly fail-closed");
  assert(Array.isArray(rules) && rules.length === 2
    && rules.some(rule => rule.FirewallRuleGroupId === groupId
      && rule.FirewallDomainListId === allowListId
      && rule.Action === "ALLOW" && rule.Priority === 10
      && rule.FirewallDomainRedirectionAction === "TRUST_REDIRECTION_DOMAIN")
    && rules.some(rule => rule.FirewallRuleGroupId === groupId
      && rule.FirewallDomainListId === listId
      && rule.Action === "BLOCK" && rule.BlockResponse === "NODATA"
      && rule.Priority === 100), "DNS Firewall rules changed");
  // Resolver returns the root wildcard as `*.` and FQDNs with a final dot.
  // Accept only that DNS presentation normalization; never broaden a pattern.
  assert(Array.isArray(domains) && domains.length === 1
    && (domains[0] === "*" || domains[0] === "*."),
    "DNS Firewall wildcard changed");
  const expectedDomains = [
    `api.ecr.${snapshot.region}.amazonaws.com`,
    `${snapshot.accountId}.dkr.ecr.${snapshot.region}.amazonaws.com`,
    `logs.${snapshot.region}.amazonaws.com`,
    `prod-${snapshot.region}-starport-layer-bucket.s3.${snapshot.region}.amazonaws.com`,
  ];
  const canonicalDomain = domain => typeof domain === "string"
    && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.?$/i.test(domain)
    ? `${domain.replace(/\.$/, "").toLowerCase()}.` : null;
  assert(Array.isArray(allowed) && allowed.length === expectedDomains.length
    && new Set(allowed.map(canonicalDomain)).size === expectedDomains.length
    && expectedDomains.every(domain => allowed.map(canonicalDomain).includes(`${domain}.`)),
  "private service DNS allowlist changed");
  return { vpcId, subnetId, groupId, associationId };
}

function aws(region, service, operation, ...args) {
  return JSON.parse(execFileSync("aws", [service, operation, "--region", region,
    ...args, "--output", "json", "--no-cli-pager"], { encoding: "utf8",
    timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }));
}

export function readDedicatedOwnerDnsBoundary(stackName, region, privateServicesStackName) {
  assert(/^openapply-staging-[a-z0-9-]{1,80}$/.test(stackName), "invalid stack name");
  assert(/^[a-z]{2}-[a-z]+-[0-9]$/.test(region), "invalid AWS region");
  const stack = aws(region, "cloudformation", "describe-stacks", "--stack-name", stackName).Stacks?.[0];
  const outputs = Object.fromEntries((stack?.Outputs ?? [])
    .map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  for (const key of OUTPUTS) assert(typeof outputs[key] === "string" && outputs[key],
    `missing ${key}`);
  const vpcId = outputs.OwnerVpcId;
  const subnetId = outputs.OwnerPrivateSubnetId;
  const accountId = /^arn:[^:]+:cloudformation:[^:]+:([0-9]{12}):/.exec(stack.StackId)?.[1];
  assert(accountId, "unable to identify AWS account");
  let gateway;
  let servicesSnapshot;
  if (privateServicesStackName) {
    assert(/^openapply-staging-[a-z0-9-]{1,80}$/.test(privateServicesStackName),
      "invalid private-services stack name");
    const services = aws(region, "cloudformation", "describe-stacks",
      "--stack-name", privateServicesStackName).Stacks?.[0];
    assert(["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(services?.StackStatus),
      "private-services stack is not complete");
    const gatewayId = services.Outputs?.find(row => row.OutputKey === "S3GatewayEndpointId")?.OutputValue;
    assert(gatewayId, "private-services stack has no S3 gateway output");
    const ownedGateway = aws(region, "cloudformation", "describe-stack-resources",
      "--stack-name", privateServicesStackName).StackResources?.find(row =>
      row.LogicalResourceId === "EcrLayerGatewayEndpoint"
        && row.ResourceType === "AWS::EC2::VPCEndpoint" && row.PhysicalResourceId === gatewayId
        && ["CREATE_COMPLETE", "UPDATE_COMPLETE"].includes(row.ResourceStatus));
    assert(ownedGateway, "S3 gateway is not owned by private-services stack");
    gateway = aws(region, "ec2", "describe-vpc-endpoints", "--vpc-endpoint-ids", gatewayId);
    const serviceOutputs = Object.fromEntries((services.Outputs ?? [])
      .map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
    const ids = ["EcrApiEndpointId", "EcrDkrEndpointId", "LogsEndpointId"]
      .map(key => serviceOutputs[key]);
    assert(ids.every(Boolean) && serviceOutputs.EndpointSecurityGroupId,
      "private-services outputs are incomplete");
    servicesSnapshot = {
      stack: services,
      resources: aws(region, "cloudformation", "describe-stack-resources",
        "--stack-name", privateServicesStackName),
      endpoints: aws(region, "ec2", "describe-vpc-endpoints", "--vpc-endpoint-ids", ...ids,
        gatewayId),
      securityGroup: aws(region, "ec2", "describe-security-groups",
        "--group-ids", serviceOutputs.EndpointSecurityGroupId),
    };
  }
  const prefixListId = servicesSnapshot?.stack?.Outputs?.find(row =>
    row.OutputKey === "S3PrefixListId")?.OutputValue;
  return { stack,
    region, accountId,
    gateway,
    services: servicesSnapshot,
    resources: aws(region, "cloudformation", "describe-stack-resources", "--stack-name", stackName),
    vpc: aws(region, "ec2", "describe-vpcs", "--vpc-ids", vpcId),
    subnet: aws(region, "ec2", "describe-subnets", "--subnet-ids", subnetId),
    routes: aws(region, "ec2", "describe-route-tables", "--filters",
      `Name=association.subnet-id,Values=${subnetId}`),
    managedPrefixList: prefixListId ? aws(region, "ec2", "describe-managed-prefix-lists",
      "--prefix-list-ids", prefixListId) : undefined,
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
    allowed: aws(region, "route53resolver", "list-firewall-domains",
      "--firewall-domain-list-id", outputs.OwnerPrivateServiceDomainListId),
    config: aws(region, "route53resolver", "get-firewall-config", "--resource-id", vpcId),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stackName = process.argv[2];
  const region = process.argv[3];
  const privateServicesStackName = process.argv[4];
  try {
    const result = assertDedicatedOwnerDnsBoundary(readDedicatedOwnerDnsBoundary(
      stackName, region, privateServicesStackName));
    process.stdout.write(`Dedicated owner DNS boundary verified: ${result.vpcId}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

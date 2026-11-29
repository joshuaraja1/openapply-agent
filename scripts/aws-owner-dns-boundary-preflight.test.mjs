import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDedicatedOwnerDnsBoundary } from "./aws-owner-dns-boundary-preflight.mjs";

const vpcId = "vpc-12345678";
const subnetId = "subnet-12345678";
const groupId = "rslvr-frg-12345678";
const listId = "rslvr-fdl-12345678";
const associationId = "rslvr-frgassoc-12345678";
const allowListId = "rslvr-fdl-allowed";
const region = "us-east-1";
const accountId = "123456789012";
function fixture() {
  return {
    region, accountId,
    stack: { StackStatus: "CREATE_COMPLETE", Outputs: [
      ["OwnerVpcId", vpcId], ["OwnerPrivateSubnetId", subnetId],
      ["OwnerDnsFirewallRuleGroupId", groupId],
      ["OwnerDnsFirewallDomainListId", listId],
      ["OwnerDnsFirewallAssociationId", associationId],
      ["OwnerPrivateServiceDomainListId", allowListId],
    ].map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) },
    resources: { StackResources: [
      ["OwnerVpc", "AWS::EC2::VPC", vpcId],
      ["OwnerPrivateSubnet", "AWS::EC2::Subnet", subnetId],
      ["OwnerDnsFirewallRuleGroup", "AWS::Route53Resolver::FirewallRuleGroup", groupId],
      ["BlockAllDomains", "AWS::Route53Resolver::FirewallDomainList", listId],
      ["PrivateServiceDomains", "AWS::Route53Resolver::FirewallDomainList", allowListId],
      ["OwnerDnsFirewallAssociation", "AWS::Route53Resolver::FirewallRuleGroupAssociation", associationId],
    ].map(([LogicalResourceId, ResourceType, PhysicalResourceId]) => ({
      LogicalResourceId, ResourceType, PhysicalResourceId, ResourceStatus: "CREATE_COMPLETE" })) },
    vpc: { Vpcs: [{ VpcId: vpcId, CidrBlock: "10.227.0.0/24",
      IsDefault: false, Tags: [{ Key: "openapply-isolation", Value: "dedicated-owner-only" }] }] },
    subnet: { Subnets: [{ SubnetId: subnetId, VpcId: vpcId,
      MapPublicIpOnLaunch: false, Ipv6Native: false }] },
    routes: { RouteTables: [{ VpcId: vpcId, RouteTableId: "rtb-12345678",
      Associations: [{ SubnetId: subnetId, AssociationState: { State: "associated" } }],
      Routes: [{ DestinationCidrBlock: "10.227.0.0/24", GatewayId: "local",
        State: "active" }] }] },
    association: { FirewallRuleGroupAssociation: { Id: associationId, VpcId: vpcId,
      FirewallRuleGroupId: groupId, Priority: 101, Status: "COMPLETE" } },
    allAssociations: { FirewallRuleGroupAssociations: [{ Id: associationId,
      VpcId: vpcId, FirewallRuleGroupId: groupId, Priority: 101, Status: "COMPLETE" }] },
    profileAssociations: { ProfileAssociations: [] },
    config: { FirewallConfig: { ResourceId: vpcId, FirewallFailOpen: "DISABLED" } },
    rules: { FirewallRules: [{ FirewallRuleGroupId: groupId,
      FirewallDomainListId: allowListId, Priority: 10, Action: "ALLOW",
      FirewallDomainRedirectionAction: "TRUST_REDIRECTION_DOMAIN" },
    { FirewallRuleGroupId: groupId,
      FirewallDomainListId: listId, Priority: 100, Action: "BLOCK",
      BlockResponse: "NODATA" }] },
    domains: { Domains: ["*"] },
    allowed: { Domains: [
      `api.ecr.${region}.amazonaws.com`,
      `${accountId}.dkr.ecr.${region}.amazonaws.com`,
      `logs.${region}.amazonaws.com`,
      `prod-${region}-starport-layer-bucket.s3.${region}.amazonaws.com`,
    ] },
  };
}

test("accepts only a dedicated VPC with exact private-service DNS and wildcard deny", () => {
  assert.deepEqual(assertDedicatedOwnerDnsBoundary(fixture()), { vpcId, subnetId,
    groupId, associationId });
});

test("accepts AWS's terminal-dot DNS normalization without broadening domains", () => {
  const s = fixture();
  s.domains.Domains = ["*."];
  s.allowed.Domains = s.allowed.Domains.map(domain => `${domain}.`);
  assert.doesNotThrow(() => assertDedicatedOwnerDnsBoundary(s));
  for (const changed of ["*.amazonaws.com.", "api.ecr.us-east-1.amazonaws.com..",
    "api.ecr.us-east-1.amazonaws.com.evil."]) {
    const other = fixture();
    other.domains.Domains = ["*."];
    other.allowed.Domains[0] = changed;
    assert.throws(() => assertDedicatedOwnerDnsBoundary(other));
  }
  s.domains.Domains = ["*.."];
  assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
});

test("rejects a shared VPC, public subnet, or external route", () => {
  for (const alter of [
    s => { s.vpc.Vpcs[0].Tags[0].Value = "shared"; },
    s => { s.resources.StackResources[0].PhysicalResourceId = "vpc-other"; },
    s => { s.subnet.Subnets[0].MapPublicIpOnLaunch = true; },
    s => { s.routes.RouteTables[0].Routes.push({ DestinationCidrBlock: "0.0.0.0/0",
      GatewayId: "igw-123", State: "active" }); },
    s => { s.routes.RouteTables[0].Routes[0].GatewayId = "nat-123"; },
  ]) {
    const s = fixture(); alter(s);
    assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
  }
});

test("rejects fail-open, absent association, changed rules, or weakened wildcard", () => {
  for (const alter of [
    s => { s.config.FirewallConfig.FirewallFailOpen = "ENABLED"; },
    s => { s.association.FirewallRuleGroupAssociation.Status = "UPDATING"; },
    s => { s.association.FirewallRuleGroupAssociation.Priority = 100; },
    s => { s.allAssociations.FirewallRuleGroupAssociations.push({ Id: "other",
      VpcId: vpcId, FirewallRuleGroupId: "rslvr-frg-other", Priority: 1,
      Status: "COMPLETE" }); },
    s => { s.profileAssociations.ProfileAssociations.push({ ProfileId: "rp-other",
      ResourceId: vpcId, Status: "COMPLETE" }); },
    s => { s.rules.FirewallRules[1].Action = "ALLOW"; },
    s => { s.rules.FirewallRules.push({ Action: "ALLOW" }); },
    s => { s.rules.FirewallRules[0].FirewallDomainRedirectionAction = "INSPECT_REDIRECTION_DOMAIN"; },
    s => { s.domains.Domains = ["*.example.com"]; },
    s => { s.allowed.Domains.push("*.example.com"); },
  ]) {
    const s = fixture(); alter(s);
    assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
  }
});

test("accepts only the exact regional S3 gateway route", () => {
  const s = fixture();
  s.gateway = { VpcEndpoints: [{ VpcEndpointId: "vpce-123", VpcId: vpcId,
    VpcEndpointType: "Gateway", State: "available",
    ServiceName: `com.amazonaws.${region}.s3`, RouteTableIds: ["rtb-12345678"],
    PrefixListId: "pl-123",
    PolicyDocument: JSON.stringify({ Statement: [{ Effect: "Allow", Principal: "*",
      Action: "s3:GetObject",
      Resource: `arn:aws:s3:::prod-${region}-starport-layer-bucket/*` }] }) }] };
  s.managedPrefixList = { PrefixLists: [{ PrefixListId: "pl-123",
    PrefixListName: `com.amazonaws.${region}.s3`, OwnerId: "AWS",
    State: "create-complete" }] };
  s.routes.RouteTables[0].Routes.push({ DestinationPrefixListId: "pl-123",
    GatewayId: "vpce-123", State: "active" });
  assert.doesNotThrow(() => assertDedicatedOwnerDnsBoundary(s));
  s.gateway.VpcEndpoints[0].ServiceName = `com.amazonaws.${region}.dynamodb`;
  assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
});

test("requires VPC-local private endpoints owned by the service stack", () => {
  const s = fixture();
  const endpointIds = ["vpce-api", "vpce-dkr", "vpce-logs"];
  const outputNames = ["EcrApiEndpointId", "EcrDkrEndpointId", "LogsEndpointId"];
  const logicalNames = ["EcrApiEndpoint", "EcrDkrEndpoint", "LogsEndpoint"];
  const serviceNames = ["ecr.api", "ecr.dkr", "logs"];
  const sgId = "sg-owner-endpoint";
  s.gateway = { VpcEndpoints: [{ VpcEndpointId: "vpce-s3", VpcId: vpcId,
    VpcEndpointType: "Gateway", State: "available", PrefixListId: "pl-s3",
    ServiceName: `com.amazonaws.${region}.s3`, RouteTableIds: ["rtb-12345678"],
    PolicyDocument: JSON.stringify({ Statement: [{ Effect: "Allow", Principal: "*",
      Action: "s3:GetObject",
      Resource: `arn:aws:s3:::prod-${region}-starport-layer-bucket/*` }] }) }] };
  s.managedPrefixList = { PrefixLists: [{ PrefixListId: "pl-s3",
    PrefixListName: `com.amazonaws.${region}.s3`, OwnerId: "AWS",
    State: "create-complete" }] };
  s.routes.RouteTables[0].Routes.push({ DestinationPrefixListId: "pl-s3",
    GatewayId: "vpce-s3", State: "active" });
  s.services = {
    stack: { StackStatus: "CREATE_COMPLETE",
      StackId: `arn:aws:cloudformation:${region}:${accountId}:stack/service/abc`,
      Outputs: [...outputNames.map((OutputKey, i) => ({ OutputKey,
        OutputValue: endpointIds[i] })),
      { OutputKey: "S3GatewayEndpointId", OutputValue: "vpce-s3" },
      { OutputKey: "S3PrefixListId", OutputValue: "pl-s3" },
      { OutputKey: "EndpointSecurityGroupId", OutputValue: sgId }] },
    resources: { StackResources: [...logicalNames.map((LogicalResourceId, i) => ({
      LogicalResourceId, ResourceType: "AWS::EC2::VPCEndpoint",
      PhysicalResourceId: endpointIds[i] })),
    { LogicalResourceId: "EcrLayerGatewayEndpoint", PhysicalResourceId: "vpce-s3" },
    { LogicalResourceId: "EndpointSecurityGroup", PhysicalResourceId: sgId }] },
    endpoints: { VpcEndpoints: [...endpointIds.map((VpcEndpointId, i) => ({
      VpcEndpointId, VpcId: vpcId, VpcEndpointType: "Interface", State: "available",
      PrivateDnsEnabled: true, ServiceName: `com.amazonaws.${region}.${serviceNames[i]}`,
      SubnetIds: [subnetId], Groups: [{ GroupId: sgId }] })), s.gateway.VpcEndpoints[0]] },
    securityGroup: { SecurityGroups: [{ GroupId: sgId, VpcId: vpcId,
      IpPermissionsEgress: [{ IpProtocol: "-1", IpRanges: [{ CidrIp: "127.0.0.1/32" }] }] }] },
  };
  assert.doesNotThrow(() => assertDedicatedOwnerDnsBoundary(s));
  s.services.endpoints.VpcEndpoints[0].VpcId = "vpc-other";
  assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
});

test("rejects a gateway route without the exact AWS-owned regional S3 prefix list", () => {
  const s = fixture();
  s.gateway = { VpcEndpoints: [{ VpcEndpointId: "vpce-s3", VpcId: vpcId,
    VpcEndpointType: "Gateway", State: "available",
    ServiceName: `com.amazonaws.${region}.s3`, RouteTableIds: ["rtb-12345678"],
    PolicyDocument: JSON.stringify({ Statement: [{ Effect: "Allow", Principal: "*",
      Action: "s3:GetObject", Resource: `arn:aws:s3:::prod-${region}-starport-layer-bucket/*` }] }) }] };
  s.routes.RouteTables[0].Routes.push({ DestinationPrefixListId: "pl-s3",
    GatewayId: "vpce-s3", State: "active" });
  s.managedPrefixList = { PrefixLists: [{ PrefixListId: "pl-s3",
    PrefixListName: `com.amazonaws.${region}.s3`, OwnerId: "AWS", State: "create-complete" }] };
  assert.doesNotThrow(() => assertDedicatedOwnerDnsBoundary(s));
  s.managedPrefixList.PrefixLists[0].OwnerId = accountId;
  assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
  s.managedPrefixList.PrefixLists[0].OwnerId = "AWS";
  s.managedPrefixList.PrefixLists[0].PrefixListName = `com.amazonaws.${region}.dynamodb`;
  assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
});

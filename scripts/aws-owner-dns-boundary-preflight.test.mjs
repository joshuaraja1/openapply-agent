import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDedicatedOwnerDnsBoundary } from "./aws-owner-dns-boundary-preflight.mjs";

const vpcId = "vpc-12345678";
const subnetId = "subnet-12345678";
const groupId = "rslvr-frg-12345678";
const listId = "rslvr-fdl-12345678";
const associationId = "rslvr-frgassoc-12345678";
function fixture() {
  return {
    stack: { StackStatus: "CREATE_COMPLETE", Outputs: [
      ["OwnerVpcId", vpcId], ["OwnerPrivateSubnetId", subnetId],
      ["OwnerDnsFirewallRuleGroupId", groupId],
      ["OwnerDnsFirewallDomainListId", listId],
      ["OwnerDnsFirewallAssociationId", associationId],
    ].map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) },
    resources: { StackResources: [
      ["OwnerVpc", "AWS::EC2::VPC", vpcId],
      ["OwnerPrivateSubnet", "AWS::EC2::Subnet", subnetId],
      ["OwnerDnsFirewallRuleGroup", "AWS::Route53Resolver::FirewallRuleGroup", groupId],
      ["BlockAllDomains", "AWS::Route53Resolver::FirewallDomainList", listId],
      ["OwnerDnsFirewallAssociation", "AWS::Route53Resolver::FirewallRuleGroupAssociation", associationId],
    ].map(([LogicalResourceId, ResourceType, PhysicalResourceId]) => ({
      LogicalResourceId, ResourceType, PhysicalResourceId, ResourceStatus: "CREATE_COMPLETE" })) },
    vpc: { Vpcs: [{ VpcId: vpcId, CidrBlock: "10.227.0.0/24",
      IsDefault: false, Tags: [{ Key: "openapply-isolation", Value: "dedicated-owner-only" }] }] },
    subnet: { Subnets: [{ SubnetId: subnetId, VpcId: vpcId,
      MapPublicIpOnLaunch: false, Ipv6Native: false }] },
    routes: { RouteTables: [{ VpcId: vpcId,
      Associations: [{ SubnetId: subnetId, AssociationState: { State: "associated" } }],
      Routes: [{ DestinationCidrBlock: "10.227.0.0/24", GatewayId: "local",
        State: "active" }] }] },
    association: { FirewallRuleGroupAssociation: { Id: associationId, VpcId: vpcId,
      FirewallRuleGroupId: groupId, Priority: 100, Status: "COMPLETE" } },
    allAssociations: { FirewallRuleGroupAssociations: [{ Id: associationId,
      VpcId: vpcId, FirewallRuleGroupId: groupId, Priority: 100, Status: "COMPLETE" }] },
    profileAssociations: { ProfileAssociations: [] },
    config: { FirewallConfig: { ResourceId: vpcId, FirewallFailOpen: "DISABLED" } },
    rules: { FirewallRules: [{ FirewallRuleGroupId: groupId,
      FirewallDomainListId: listId, Priority: 100, Action: "BLOCK",
      BlockResponse: "NODATA" }] },
    domains: { Domains: ["*"] },
  };
}

test("accepts only a dedicated VPC with an active block-all fail-closed DNS rule", () => {
  assert.deepEqual(assertDedicatedOwnerDnsBoundary(fixture()), { vpcId, subnetId,
    groupId, associationId });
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

test("rejects fail-open, absent association, allow rule, or weakened wildcard", () => {
  for (const alter of [
    s => { s.config.FirewallConfig.FirewallFailOpen = "ENABLED"; },
    s => { s.association.FirewallRuleGroupAssociation.Status = "UPDATING"; },
    s => { s.allAssociations.FirewallRuleGroupAssociations.push({ Id: "other",
      VpcId: vpcId, FirewallRuleGroupId: "rslvr-frg-other", Priority: 1,
      Status: "COMPLETE" }); },
    s => { s.profileAssociations.ProfileAssociations.push({ ProfileId: "rp-other",
      ResourceId: vpcId, Status: "COMPLETE" }); },
    s => { s.rules.FirewallRules[0].Action = "ALLOW"; },
    s => { s.rules.FirewallRules.push({ Action: "ALLOW" }); },
    s => { s.domains.Domains = ["*.example.com"]; },
  ]) {
    const s = fixture(); alter(s);
    assert.throws(() => assertDedicatedOwnerDnsBoundary(s));
  }
});

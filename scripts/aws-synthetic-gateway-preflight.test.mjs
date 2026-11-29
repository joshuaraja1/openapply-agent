import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertSyntheticGatewayDrillTopology } from './aws-synthetic-gateway-preflight.mjs';

const outputs = record => Object.entries(record).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue }));
const params = record => Object.entries(record).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }));
function fixture() {
  const isolation = {
    Parameters: params({ EnableReviewedIsolation: 'true' }),
    Outputs: outputs({ IsolatedSubnetId: 'subnet-123abc', ReviewedTaskSecurityGroupId: 'sg-111abc',
      EndpointSecurityGroupId: 'sg-222abc', S3PrefixListId: 'pl-123abc', S3GatewayEndpointId: 'vpce-123abc' }),
  };
  const gateway = {
    Parameters: params({ EnableSyntheticGateway: 'true', ReviewedTaskSubnetId: 'subnet-123abc',
      ReviewedTaskSecurityGroupId: 'sg-111abc' }),
    Outputs: outputs({ DrillClientSubnetId: 'subnet-123abc', DrillClientSecurityGroupId: 'sg-111abc',
      GatewayListenerSecurityGroupId: 'sg-333abc', SecretEndpointSecurityGroupId: 'sg-444abc' }),
  };
  const subnet = { SubnetId: 'subnet-123abc', VpcId: 'vpc-123abc', MapPublicIpOnLaunch: false };
  const routeTables = [{ VpcId: 'vpc-123abc', Associations: [{ SubnetId: 'subnet-123abc',
    AssociationState: { State: 'associated' } }], Routes: [
    { GatewayId: 'local', State: 'active' },
    { GatewayId: 'vpce-123abc', DestinationPrefixListId: 'pl-123abc', State: 'active' },
  ] }];
  const group = (port, id) => ({ IpProtocol: 'tcp', FromPort: port, ToPort: port,
    UserIdGroupPairs: [{ GroupId: id }] });
  const reviewedGroup = { GroupId: 'sg-111abc', VpcId: 'vpc-123abc', IpPermissions: [],
    IpPermissionsEgress: [group(443, 'sg-222abc'), group(8080, 'sg-333abc'),
      group(443, 'sg-444abc'), { IpProtocol: 'tcp', FromPort: 443, ToPort: 443,
        PrefixListIds: [{ PrefixListId: 'pl-123abc' }] }] };
  return { isolation, gateway, subnet, routeTables, reviewedGroup };
}

test('accepts only the reviewed NAT-free subnet and exact gateway SG edges', () => {
  assert.equal(assertSyntheticGatewayDrillTopology(fixture()).reviewedSubnetId, 'subnet-123abc');
});

test('accepts AWS grouping three 443 destinations in one permission', () => {
  const state = fixture();
  state.reviewedGroup.IpPermissionsEgress = [
    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443,
      UserIdGroupPairs: [{ GroupId: 'sg-222abc' }, { GroupId: 'sg-444abc' }],
      PrefixListIds: [{ PrefixListId: 'pl-123abc' }] },
    { IpProtocol: 'tcp', FromPort: 8080, ToPort: 8080,
      UserIdGroupPairs: [{ GroupId: 'sg-333abc' }] },
  ];
  assert.equal(assertSyntheticGatewayDrillTopology(state).reviewedGroupId, 'sg-111abc');
  state.reviewedGroup.IpPermissionsEgress[0].UserIdGroupPairs.push({ GroupId: 'sg-555abc' });
  assert.throws(() => assertSyntheticGatewayDrillTopology(state), /private gateway edges/);
});

test('rejects gateway task subnet substitution for the drill client', () => {
  const state = fixture();
  state.gateway.Outputs.find(item => item.OutputKey === 'DrillClientSubnetId').OutputValue = 'subnet-999abc';
  assert.throws(() => assertSyntheticGatewayDrillTopology(state), /not bound/);
});

test('rejects a NAT route and extra security-group egress', () => {
  const state = fixture();
  state.routeTables[0].Routes.push({ NatGatewayId: 'nat-123', DestinationCidrBlock: '0.0.0.0/0', State: 'active' });
  assert.throws(() => assertSyntheticGatewayDrillTopology(state), /unexpected route/);
  const state2 = fixture();
  state2.reviewedGroup.IpPermissionsEgress.push({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443,
    IpRanges: [{ CidrIp: '0.0.0.0/0' }] });
  assert.throws(() => assertSyntheticGatewayDrillTopology(state2), /private gateway edges/);
});

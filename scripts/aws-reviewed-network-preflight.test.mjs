import assert from 'node:assert/strict';
import test from 'node:test';
import { assertReviewedIsolation } from './aws-reviewed-network-preflight.mjs';

const stack = (values, parameters = []) => ({
  Outputs: Object.entries(values).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
  Parameters: parameters.map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })),
});
const fixture = () => ({
  isolated: stack({ IsolatedSubnetId: 'subnet-b0123456', ReviewedTaskSecurityGroupId: 'sg-b0123456',
    EndpointSecurityGroupId: 'sg-c0123456', S3GatewayEndpointId: 'vpce-a0123456',
    S3PrefixListId: 'pl-a0123456' }, [['EnableReviewedIsolation', 'true']]),
  preview: { egress: stack({ PrivateSubnetId: 'subnet-a0123456' }),
    browser: stack({ EgressOnlySecurityGroupId: 'sg-a0123456' }) },
  launcher: stack({ LauncherFunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:launcher' },
    [['ReviewedPrivateSubnetIds', 'subnet-b0123456'],
      ['ReviewedEcsSecurityGroupId', 'sg-b0123456'],
      ['PrivateSubnetIds', 'subnet-a0123456'],
      ['EcsSecurityGroupId', 'sg-a0123456'],
      ['EnableReviewedGreenhouseRuns', 'false'],
      ['EcsReviewedGreenhouseTaskDefinitionArn', 'arn:aws:ecs:us-east-1:123456789012:task-definition/reviewed:1']]),
  launcherFunction: {
    FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:launcher',
    Environment: { Variables: { REVIEWED_PRIVATE_SUBNET_IDS: 'subnet-b0123456',
      REVIEWED_ECS_SECURITY_GROUP_ID: 'sg-b0123456', PRIVATE_SUBNET_IDS: 'subnet-a0123456',
      ECS_SECURITY_GROUP_ID: 'sg-a0123456', FARGATE_REAL_SUBMISSION_ENABLED: 'false' } },
  },
  subnet: { SubnetId: 'subnet-b0123456', VpcId: 'vpc-a0123456', MapPublicIpOnLaunch: false },
  routeTables: [{ RouteTableId: 'rtb-a0123456', VpcId: 'vpc-a0123456',
    Associations: [{ SubnetId: 'subnet-b0123456', AssociationState: { State: 'associated' } }],
    Routes: [{ DestinationCidrBlock: '172.31.0.0/16', GatewayId: 'local', State: 'active' },
      { DestinationPrefixListId: 'pl-a0123456', GatewayId: 'vpce-a0123456', State: 'active' }] }],
  securityGroup: { GroupId: 'sg-b0123456', VpcId: 'vpc-a0123456', IpPermissions: [],
    IpPermissionsEgress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443,
      UserIdGroupPairs: [{ GroupId: 'sg-c0123456' }] },
    { IpProtocol: 'tcp', FromPort: 443, ToPort: 443,
      PrefixListIds: [{ PrefixListId: 'pl-a0123456' }] }] },
  prefixList: { PrefixListId: 'pl-a0123456', OwnerId: 'AWS',
    PrefixListName: 'com.amazonaws.us-east-1.s3' },
  s3EndpointDetails: { VpcEndpointId: 'vpce-a0123456', State: 'available',
    VpcEndpointType: 'Gateway', PolicyDocument: JSON.stringify({ Statement: [{
      Effect: 'Allow', Principal: '*', Action: 's3:GetObject',
      Resource: 'arn:aws:s3:::prod-us-east-1-starport-layer-bucket/*' }] }) },
});

test('accepts only the exact deployed NAT-free isolation topology', () => {
  assert.deepEqual(assertReviewedIsolation(fixture()), { subnetId: 'subnet-b0123456',
    securityGroupId: 'sg-b0123456', routeTableId: 'rtb-a0123456' });
});

test('rejects a NAT route, broad egress and reused preview resources', () => {
  const nat = fixture();
  nat.routeTables[0].Routes.push({ DestinationCidrBlock: '0.0.0.0/0',
    NatGatewayId: 'nat-a0123456', State: 'active' });
  assert.throws(() => assertReviewedIsolation(nat), /default route/);
  const broad = fixture();
  broad.securityGroup.IpPermissionsEgress.push({ IpProtocol: 'tcp', FromPort: 443,
    ToPort: 443, IpRanges: [{ CidrIp: '0.0.0.0/0' }] });
  assert.throws(() => assertReviewedIsolation(broad), /broad egress/);
  const reused = fixture();
  reused.preview.egress.Outputs[0].OutputValue = 'subnet-b0123456';
  assert.throws(() => assertReviewedIsolation(reused), /reuses preview NAT/);
  const upload = fixture();
  upload.s3EndpointDetails.PolicyDocument = JSON.stringify({ Statement: [{
    Effect: 'Allow', Principal: '*', Action: 's3:PutObject', Resource: '*' }] });
  assert.throws(() => assertReviewedIsolation(upload), /S3 endpoint policy/);
});

test('rejects deployed launcher drift and requires an ENI proof for activated mode', () => {
  const wrongStack = fixture();
  wrongStack.launcher.Parameters.find(item => item.ParameterKey === 'ReviewedPrivateSubnetIds')
    .ParameterValue = 'subnet-d0123456';
  assert.throws(() => assertReviewedIsolation(wrongStack), /Deployed launcher/);
  const wrongLambda = fixture();
  wrongLambda.launcherFunction.Environment.Variables.REVIEWED_ECS_SECURITY_GROUP_ID = 'sg-d0123456';
  assert.throws(() => assertReviewedIsolation(wrongLambda), /Deployed launcher/);
  const activated = fixture();
  activated.launcher.Parameters.find(item => item.ParameterKey === 'EnableReviewedGreenhouseRuns')
    .ParameterValue = 'true';
  activated.launcherFunction.Environment.Variables.FARGATE_REAL_SUBMISSION_ENABLED = 'true';
  assert.throws(() => assertReviewedIsolation(activated), /requires a running task ENI proof/);
  activated.task = { lastStatus: 'RUNNING',
    taskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/reviewed:1',
    attachments: [{ type: 'ElasticNetworkInterface', details: [
      { name: 'subnetId', value: 'subnet-b0123456' },
      { name: 'networkInterfaceId', value: 'eni-a0123456' }] }] };
  activated.taskEni = { NetworkInterfaceId: 'eni-a0123456', SubnetId: 'subnet-b0123456',
    VpcId: 'vpc-a0123456', Groups: [{ GroupId: 'sg-b0123456' }] };
  assert.equal(assertReviewedIsolation(activated).subnetId, 'subnet-b0123456');
  activated.taskEni.Groups[0].GroupId = 'sg-d0123456';
  assert.throws(() => assertReviewedIsolation(activated), /Launched reviewed task ENI/);
  assert.throws(() => assertReviewedIsolation({ ...fixture(), requireTaskProof: true }),
    /requires a running task ENI proof/);
});

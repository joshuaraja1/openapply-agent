import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const output = (stack, key) => stack.Outputs?.find(item => item.OutputKey === key)?.OutputValue;
const parameter = (stack, key) => stack.Parameters?.find(item => item.ParameterKey === key)?.ParameterValue;
const groupTargets = rule => (rule.UserIdGroupPairs ?? []).map(item => item.GroupId);

export function assertSyntheticGatewayDrillTopology({ isolation, gateway, subnet,
  routeTables, reviewedGroup }) {
  const reviewedSubnetId = output(isolation, 'IsolatedSubnetId');
  const reviewedGroupId = output(isolation, 'ReviewedTaskSecurityGroupId');
  const listenerGroupId = output(gateway, 'GatewayListenerSecurityGroupId');
  const secretGroupId = output(gateway, 'SecretEndpointSecurityGroupId');
  const endpointGroupId = output(isolation, 'EndpointSecurityGroupId');
  const s3PrefixListId = output(isolation, 'S3PrefixListId');
  const s3EndpointId = output(isolation, 'S3GatewayEndpointId');
  if (parameter(isolation, 'EnableReviewedIsolation') !== 'true'
    || parameter(gateway, 'EnableSyntheticGateway') !== 'true'
    || !/^subnet-[a-f0-9]+$/.test(reviewedSubnetId ?? '')
    || !/^sg-[a-f0-9]+$/.test(reviewedGroupId ?? '')
    || !/^sg-[a-f0-9]+$/.test(listenerGroupId ?? '')
    || !/^sg-[a-f0-9]+$/.test(secretGroupId ?? '')
    || !/^sg-[a-f0-9]+$/.test(endpointGroupId ?? '')
    || !/^pl-[a-f0-9]+$/.test(s3PrefixListId ?? '')
    || !/^vpce-[a-f0-9]+$/.test(s3EndpointId ?? '')
    || parameter(gateway, 'ReviewedTaskSubnetId') !== reviewedSubnetId
    || parameter(gateway, 'ReviewedTaskSecurityGroupId') !== reviewedGroupId
    || output(gateway, 'DrillClientSubnetId') !== reviewedSubnetId
    || output(gateway, 'DrillClientSecurityGroupId') !== reviewedGroupId) {
    throw new Error('Drill client is not bound to reviewed isolated stack');
  }
  if (subnet.SubnetId !== reviewedSubnetId || subnet.MapPublicIpOnLaunch !== false
    || !subnet.VpcId || reviewedGroup.GroupId !== reviewedGroupId
    || reviewedGroup.VpcId !== subnet.VpcId || (reviewedGroup.IpPermissions ?? []).length) {
    throw new Error('Reviewed subnet or security group is not private');
  }
  const associated = routeTables.filter(table => table.VpcId === subnet.VpcId
    && table.Associations?.some(item => item.SubnetId === reviewedSubnetId
      && item.AssociationState?.State === 'associated'));
  if (associated.length !== 1 || !associated[0].Routes?.some(route => route.GatewayId === 'local')
    || associated[0].Routes.some(route => route.State !== 'active'
      || !((route.GatewayId === 'local' && !route.DestinationPrefixListId)
        || (route.GatewayId === s3EndpointId && route.DestinationPrefixListId === s3PrefixListId)))) {
    throw new Error('Reviewed drill subnet has an unexpected route');
  }
  const egress = reviewedGroup.IpPermissionsEgress ?? [];
  const hasExact = (port, groupId) => egress.some(rule => rule.IpProtocol === 'tcp'
    && rule.FromPort === port && rule.ToPort === port
    && groupTargets(rule).length === 1 && groupTargets(rule)[0] === groupId
    && !(rule.IpRanges?.length || rule.Ipv6Ranges?.length || rule.PrefixListIds?.length));
  const hasS3 = egress.some(rule => rule.IpProtocol === 'tcp'
    && rule.FromPort === 443 && rule.ToPort === 443
    && rule.PrefixListIds?.length === 1
    && rule.PrefixListIds[0].PrefixListId === s3PrefixListId
    && !(rule.UserIdGroupPairs?.length || rule.IpRanges?.length || rule.Ipv6Ranges?.length));
  if (egress.length !== 4 || !hasExact(8080, listenerGroupId)
    || !hasExact(443, secretGroupId) || !hasExact(443, endpointGroupId) || !hasS3
    || egress.some(rule => rule.IpProtocol === '-1'
      || rule.IpRanges?.length || rule.Ipv6Ranges?.length)) {
    throw new Error('Reviewed drill group does not have only private gateway edges');
  }
  return { reviewedSubnetId, reviewedGroupId, listenerGroupId };
}

function aws(region, ...args) {
  return JSON.parse(execFileSync('aws', ['--region', region, ...args, '--output', 'json'],
    { encoding: 'utf8', timeout: 20_000, maxBuffer: 2 * 1024 * 1024 }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [isolationName, gatewayName] = process.argv.slice(2);
  const region = process.env.AWS_REGION;
  if (!region || !isolationName || !gatewayName) {
    throw new Error('Usage: AWS_REGION=... node scripts/aws-synthetic-gateway-preflight.mjs <isolation-stack> <gateway-stack>');
  }
  const isolation = aws(region, 'cloudformation', 'describe-stacks', '--stack-name', isolationName).Stacks?.[0];
  const gateway = aws(region, 'cloudformation', 'describe-stacks', '--stack-name', gatewayName).Stacks?.[0];
  if (!isolation || !gateway) throw new Error('Staging stack unavailable');
  const subnetId = output(isolation, 'IsolatedSubnetId');
  const groupId = output(isolation, 'ReviewedTaskSecurityGroupId');
  const subnet = aws(region, 'ec2', 'describe-subnets', '--subnet-ids', subnetId).Subnets?.[0];
  const routeTables = aws(region, 'ec2', 'describe-route-tables', '--filters',
    `Name=association.subnet-id,Values=${subnetId}`).RouteTables ?? [];
  const reviewedGroup = aws(region, 'ec2', 'describe-security-groups', '--group-ids', groupId).SecurityGroups?.[0];
  assertSyntheticGatewayDrillTopology({ isolation, gateway, subnet, routeTables, reviewedGroup });
  process.stdout.write('Synthetic gateway client matches reviewed isolated subnet and SG\n');
}

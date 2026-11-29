import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const id = (value, pattern, name) => {
  if (!pattern.test(value ?? '')) throw new Error(`Invalid ${name}`);
  return value;
};
const output = (stack, key) => {
  const value = stack.Outputs?.find(item => item.OutputKey === key)?.OutputValue;
  if (!value) throw new Error(`Missing ${key} stack output`);
  return value;
};

/** Inspect actual EC2 objects. This is an operator gate, not a substitute for
 * launch-time enforcement or the trusted browser owner. */
export function assertReviewedIsolation({ isolated, preview, subnet, routeTables,
  securityGroup, prefixList, s3EndpointDetails }) {
  const reviewedSubnet = id(output(isolated, 'IsolatedSubnetId'), /^subnet-[a-f0-9]+$/, 'isolated subnet');
  const reviewedGroup = id(output(isolated, 'ReviewedTaskSecurityGroupId'), /^sg-[a-f0-9]+$/, 'reviewed group');
  const endpointGroup = id(output(isolated, 'EndpointSecurityGroupId'), /^sg-[a-f0-9]+$/, 'endpoint group');
  const s3Endpoint = id(output(isolated, 'S3GatewayEndpointId'), /^vpce-[a-f0-9]+$/, 'S3 endpoint');
  const s3Prefix = id(output(isolated, 'S3PrefixListId'), /^pl-[a-f0-9]+$/, 'S3 prefix list');
  if (prefixList.PrefixListId !== s3Prefix || prefixList.OwnerId !== 'AWS'
    || !/^com\.amazonaws\.[a-z0-9-]+\.s3$/.test(prefixList.PrefixListName ?? '')) {
    throw new Error('S3 prefix list is not AWS managed S3');
  }
  const policy = JSON.parse(s3EndpointDetails.PolicyDocument ?? '{}');
  const statements = policy.Statement ?? [];
  const region = prefixList.PrefixListName.split('.')[2];
  if (s3EndpointDetails.VpcEndpointId !== s3Endpoint
    || s3EndpointDetails.State !== 'available'
    || s3EndpointDetails.VpcEndpointType !== 'Gateway'
    || statements.length !== 1
    || statements[0].Effect !== 'Allow'
    || statements[0].Principal !== '*'
    || statements[0].Action !== 's3:GetObject'
    || !new RegExp(`^arn:aws[a-z-]*:s3:::prod-${region}-starport-layer-bucket/\\*$`)
      .test(statements[0].Resource ?? '')) {
    throw new Error('S3 endpoint policy permits unreviewed access');
  }
  if (isolated.Parameters?.find(item => item.ParameterKey === 'EnableReviewedIsolation')?.ParameterValue !== 'true') {
    throw new Error('Isolation stack is disabled');
  }
  if (reviewedSubnet === output(preview.egress, 'PrivateSubnetId')
    || reviewedGroup === output(preview.browser, 'EgressOnlySecurityGroupId')) {
    throw new Error('Reviewed network reuses preview NAT resources');
  }
  if (subnet.SubnetId !== reviewedSubnet || !subnet.VpcId || subnet.MapPublicIpOnLaunch !== false) {
    throw new Error('Reviewed subnet does not match private stack output');
  }
  const associated = routeTables.filter(table => table.Associations?.some(item =>
    item.SubnetId === reviewedSubnet && item.AssociationState?.State === 'associated'));
  if (associated.length !== 1 || associated[0].VpcId !== subnet.VpcId) {
    throw new Error('Reviewed subnet lacks one explicit VPC route table association');
  }
  const routes = associated[0].Routes ?? [];
  if (!routes.some(route => route.GatewayId === 'local')) throw new Error('Local VPC route missing');
  for (const route of routes) {
    if (route.State !== 'active') throw new Error('Inactive reviewed route');
    if (route.DestinationCidrBlock === '0.0.0.0/0'
      || route.DestinationIpv6CidrBlock === '::/0') throw new Error('Reviewed subnet has a default route');
    if (route.GatewayId === 'local' && !route.DestinationPrefixListId
      && !route.NatGatewayId && !route.TransitGatewayId && !route.NetworkInterfaceId) continue;
    if (route.DestinationPrefixListId === s3Prefix && route.GatewayId === s3Endpoint
      && !route.DestinationCidrBlock && !route.DestinationIpv6CidrBlock) continue;
    throw new Error('Reviewed subnet has an unapproved route');
  }
  if (securityGroup.GroupId !== reviewedGroup || securityGroup.VpcId !== subnet.VpcId
    || (securityGroup.IpPermissions ?? []).length !== 0) {
    throw new Error('Reviewed task security group mismatch or unexpected ingress');
  }
  const egress = securityGroup.IpPermissionsEgress ?? [];
  if (egress.length !== 2 || !egress.every(rule => rule.IpProtocol === 'tcp'
    && rule.FromPort === 443 && rule.ToPort === 443
    && !(rule.IpRanges?.length || rule.Ipv6Ranges?.length))) {
    throw new Error('Reviewed task security group has broad egress');
  }
  const destinations = egress.map(rule => {
    const groups = rule.UserIdGroupPairs ?? [];
    const prefixes = rule.PrefixListIds ?? [];
    if (groups.length === 1 && prefixes.length === 0) return `sg:${groups[0].GroupId}`;
    if (prefixes.length === 1 && groups.length === 0) return `pl:${prefixes[0].PrefixListId}`;
    throw new Error('Reviewed task security group has unapproved egress destination');
  }).sort();
  if (JSON.stringify(destinations) !== JSON.stringify([`sg:${endpointGroup}`, `pl:${s3Prefix}`].sort())) {
    throw new Error('Reviewed task egress does not match private endpoints');
  }
  return { subnetId: reviewedSubnet, securityGroupId: reviewedGroup,
    routeTableId: associated[0].RouteTableId };
}

function aws(region, ...args) {
  return JSON.parse(execFileSync('aws', [...args, '--region', region, '--output', 'json'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [region, isolationName, previewEgressName, previewBrowserName] = process.argv.slice(2);
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(region ?? '')
    || [isolationName, previewEgressName, previewBrowserName].some(name =>
      !/^[A-Za-z0-9-]{1,128}$/.test(name ?? ''))) {
    throw new Error('Usage: node scripts/aws-reviewed-network-preflight.mjs REGION ISOLATION_STACK PREVIEW_EGRESS_STACK PREVIEW_BROWSER_STACK');
  }
  const stack = name => aws(region, 'cloudformation', 'describe-stacks', '--stack-name', name).Stacks[0];
  const isolated = stack(isolationName);
  const preview = { egress: stack(previewEgressName), browser: stack(previewBrowserName) };
  const subnetId = output(isolated, 'IsolatedSubnetId');
  const securityGroupId = output(isolated, 'ReviewedTaskSecurityGroupId');
  const subnet = aws(region, 'ec2', 'describe-subnets', '--subnet-ids', subnetId).Subnets[0];
  const routeTables = aws(region, 'ec2', 'describe-route-tables', '--filters',
    `Name=association.subnet-id,Values=${subnetId}`).RouteTables;
  const securityGroup = aws(region, 'ec2', 'describe-security-groups',
    '--group-ids', securityGroupId).SecurityGroups[0];
  const prefixList = aws(region, 'ec2', 'describe-managed-prefix-lists', '--prefix-list-ids',
    output(isolated, 'S3PrefixListId')).PrefixLists[0];
  const s3EndpointDetails = aws(region, 'ec2', 'describe-vpc-endpoints', '--vpc-endpoint-ids',
    output(isolated, 'S3GatewayEndpointId')).VpcEndpoints[0];
  const result = assertReviewedIsolation({ isolated, preview, subnet, routeTables,
    securityGroup, prefixList, s3EndpointDetails });
  process.stdout.write(`Reviewed network preflight passed for ${result.subnetId} ${result.securityGroupId}\n`);
}

# Dedicated synthetic owner DNS boundary

`deploy/aws/synthetic-owner-dns-boundary-staging.yaml` defaults to
`EnableSyntheticOwnerDnsBoundary=false`, creating **no resources**. If enabled
in a reviewed staging change set, it creates a separate IPv4-only VPC and
private subnet with only a local route. A Route 53 Resolver DNS Firewall rule
group allows only four exact AWS service hostnames and then blocks the `*`
domain list. It is associated with this VPC alone.
Attaching the rule group to the existing shared staging VPC would change DNS
for unrelated services, so this template does not accept an existing VPC ID.

The template does not create an ECS task, VPC endpoint, NAT gateway, internet
gateway, public route, or security group. The separate disabled private-service
and synthetic-owner runtime stacks must be activated in order, with the live
preflight and a controlled negative egress drill between stages. See
`docs/synthetic-owner-private-services.md`. The four DNS entries include the
account's ECR registry, ECR API, CloudWatch Logs, and the regional ECR layer
bucket; they do not grant general `amazonaws.com` subdomain resolution.
The allow rule trusts a DNS redirection chain only when its original name is
one of those exact AWS-controlled names; this avoids broad wildcard rules for
VPC endpoint CNAMEs. A live query test must confirm that this is sufficient.

After a dedicated stack is enabled, run:

```sh
node scripts/aws-owner-dns-boundary-preflight.mjs \
  openapply-staging-synthetic-owner-dns us-east-1 \
  openapply-staging-synthetic-owner-private-services
```

The preflight reads live CloudFormation, EC2 route, and Resolver state. It
requires the stack's exact VPC/subnet/rule group/domain lists/association IDs,
an associated private IPv4-only subnet with only the `local` and exact S3
gateway routes, ordered exact-service `ALLOW` and wildcard `BLOCK`/`NODATA`
rules, a completed association, and `FirewallFailOpen=DISABLED`. The optional
third argument verifies three interface endpoints and the S3 gateway are
stack-owned, active, in the same VPC, and scoped to the owner subnet. It fails
if any part drifts. No staging stack or task was deployed by this PR.
It also enumerates every direct DNS Firewall association and every Route 53
Profile association for the VPC. Any extra association fails the preflight:
a lower-priority allow rule group or Profile could otherwise override the
wildcard deny.

If AWS returns any fail-open value other than `DISABLED`, an operator must set
the dedicated VPC to fail closed before proceeding, for example with
`aws route53resolver update-firewall-config --resource-id VPC_ID --firewall-fail-open DISABLED`.
The preflight reads the value back; a template default alone is insufficient.

DNS Firewall filters queries sent to the VPC Resolver. It does not filter
direct HTTPS or all possible alternate name resolution. The future owner
task still needs deny-by-default route/security-group policy, no UDP egress,
private endpoint restrictions, and a controlled test showing DNS queries,
WebRTC/UDP, redirects, and popups cannot reach an unapproved destination.
That test must also confirm image pull and logging continue to work.

AWS documents [VPC-wide association and default fail-closed behavior](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-dns-firewall-vpc-configuration.html)
and the [allow-list then wildcard-block rule order](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-dns-firewall-getting-started.html).

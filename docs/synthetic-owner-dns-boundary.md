# Dedicated synthetic owner DNS boundary

`deploy/aws/synthetic-owner-dns-boundary-staging.yaml` defaults to
`EnableSyntheticOwnerDnsBoundary=false`, creating **no resources**. If enabled
in a reviewed staging change set, it creates a separate IPv4-only VPC and
private subnet with only a local route. A Route 53 Resolver DNS Firewall rule
group blocks the `*` domain list and is associated with this VPC alone.
Attaching the rule group to the existing shared staging VPC would change DNS
for unrelated services, so this template does not accept an existing VPC ID.

The template does not create an ECS task, VPC endpoint, NAT gateway, internet
gateway, public route, or security group. It is deliberately **not connected**
to the synthetic owner task in #381. That task's present VPC is shared, so
neither it nor any future real owner can claim DNS confinement from this
template alone. A separate reviewed integration must move the task and its
required private ECR, logs, and S3 endpoints into this dedicated VPC and
extend the DNS policy only for exact endpoint names proven necessary.

After a dedicated stack is enabled, run:

```sh
node scripts/aws-owner-dns-boundary-preflight.mjs \
  openapply-staging-synthetic-owner-dns us-east-1
```

The preflight reads live CloudFormation, EC2 route, and Resolver state. It
requires the stack's exact VPC/subnet/rule group/domain list/association IDs,
an associated private IPv4-only subnet with no route beyond `local`, a single
`BLOCK`/`NODATA` wildcard DNS rule, a completed association, and
`FirewallFailOpen=DISABLED`. It fails if any part drifts. The task cannot run
inside this VPC until its private service endpoints and security groups are
added and tested. No staging stack or task was deployed by this PR.
It also enumerates every direct DNS Firewall association and every Route 53
Profile association for the VPC. Any extra association fails the preflight:
a lower-priority allow rule group or Profile could otherwise override the
wildcard deny.

DNS Firewall filters queries sent to the VPC Resolver. It does not filter
direct HTTPS or all possible alternate name resolution. The future owner
task still needs deny-by-default route/security-group policy, no UDP egress,
private endpoint restrictions, and a controlled test showing DNS queries,
WebRTC/UDP, redirects, and popups cannot reach an unapproved destination.
That test must also confirm image pull and logging continue to work.

AWS documents [VPC-wide association and default fail-closed behavior](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-dns-firewall-vpc-configuration.html)
and the [allow-list then wildcard-block rule order](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-dns-firewall-getting-started.html).

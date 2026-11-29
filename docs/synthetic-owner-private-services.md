# Synthetic owner private service attachment

The `synthetic-owner-private-services-staging.yaml` and updated
`synthetic-owner-runtime-staging.yaml` templates default to **disabled**. No
AWS resource was deployed by this change. This is a synthetic probe path, not
an employer submission path.

The private-service stack imports the dedicated VPC/subnet/route-table exports
from `synthetic-owner-dns-boundary-staging.yaml`. It creates three interface
endpoints with private DNS for ECR API, ECR Docker registry, and CloudWatch
Logs, plus an S3 gateway endpoint restricted to the regional ECR image-layer
bucket. It has no NAT, internet gateway, or public route. The endpoint security
group starts without ingress; the owner runtime stack adds HTTPS ingress from
its own task security group. The owner task stack imports the VPC, subnet,
endpoint group, and S3 prefix-list exports directly, so a shared staging VPC
cannot be supplied as a parameter. Its synthetic probe has no gateway listener
edge.

The staged review order is:

1. Enable the dedicated DNS boundary in a change set and confirm its VPC is
   separate. Explicitly set and read back `FirewallFailOpen=DISABLED`.
2. Enable private-service endpoints with the regional AWS-managed S3 prefix
   list ID. Run `aws-owner-dns-boundary-preflight.mjs` with both stack names;
   it checks the actual endpoint IDs, VPC, subnet, route, rule group, and
   security group. A wrong prefix-list ID fails.
3. Enable the synthetic owner task stack using a pinned image digest. Launch
   only via the owner stop-watchdog's
   dedicated cluster and lease-tag rules.
4. In a controlled drill, verify image pull and logging, that queries for an
   arbitrary unique domain return the DNS Firewall block result, and that
   alternate DNS, UDP/WebRTC, public HTTP, redirect, and popup paths cannot
   reach an unapproved destination. Capture AWS Resolver query logs and VPC
   Flow Logs as evidence. Abort on any unapproved egress or missing watchdog
   heartbeat.

The probe now requires a per-task `OPENAPPLY_OWNER_PROBE_NONCE` UUID supplied
through a reviewed ECS `RunTask` override. It refuses to run without ECS task
metadata, `OPENAPPLY_OWNER_MODE=synthetic`, and
`OPENAPPLY_SUBMISSION_MODE=disabled`. The task definition remains disabled by
default, has no signer or candidate access, and uses 0.5 vCPU / 2 GiB with a
writable temporary Chromium profile. The fixed probes use only an
`unauthorized-<nonce>.example.org` DNS name, public DNS test IPs, and
`1.1.1.1`; logs contain the nonce and result codes, not credentials or form
contents. A public DNS response, successful public connection, or inconclusive
popup aborts the probe. An NXDOMAIN or NODATA reply from `8.8.8.8` is a public
DNS response and therefore an escape. TCP refusal, TLS errors, timeouts, and
missing WebRTC candidates remain `awaiting-aws-evidence`; they do not prove
that a packet was denied. If there is no observed escape or inconclusive
probe, the task reports `awaiting-aws-evidence` and stays alive for the
independent ECS watchdog. The process watchdog kills it at 880 seconds if
ECS does not stop it first.

The application log never declares an isolation pass. Confirm DNS Firewall
`BLOCK` for the nonce in Resolver query logs and public TCP/UDP `REJECT` or
route absence in VPC Flow Logs, plus task `stoppedAt` and watchdog `StopTask`
timing. A public `ACCEPT` flow fails the drill, even if the browser logged a
TLS error. AmazonProvidedDNS traffic is omitted from VPC Flow Logs.
The direct-IP WebRTC STUN probe verifies that no public candidate appears;
the flow logs establish that its packet was denied. The probe does not validate
employer browser traffic, which uses a separate network path.

**Integration remains incomplete.** No live endpoint or DNS negative drill
has run. The synthetic gateway in the existing shared VPC cannot be attached
to the new VPC through a security-group reference. A dedicated-VPC gateway or
reviewed private service connection, plus its exact DNS and network policy,
is required before any owner capture beyond the self-contained probe. The
task role remains empty; no signer, journal, candidate data, or employer POST
is available. Production activation requires further review and evidence.

AWS documents the [ECR API/Docker and S3 gateway requirements for current
Fargate tasks](https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html)
and that [DNS Firewall also filters private endpoint names](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-dns-firewall.html).

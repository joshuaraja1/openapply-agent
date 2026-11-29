# Synthetic owner network drill, 2026-11-29

This is a staging-only isolation drill. No job seeker profile, signing key,
employer POST, or real application was present in these tasks. The real
submission switch stayed disabled.

## Reviewed setup

- Dedicated VPC `vpc-08792b45b449a3a60`, private subnet
  `subnet-0a8783cb23007e3f7`, and no public IP. The live DNS boundary
  preflight passed with DNS Firewall association priority 101 and fail-open
  disabled. The route table had only its local route and the regional S3
  gateway prefix-list route; there was no internet or NAT route.
- Private ECR API, ECR registry, and CloudWatch Logs interface endpoints and
  an S3 gateway endpoint were active. The live private-services preflight
  passed.
- Resolver query logs and private-subnet VPC Flow Logs were active with
  three-day retention. The live observability preflight passed.
- A separate EventBridge rule invoked the ECS StopTask watchdog every minute
  in the dedicated owner cluster. The Lambda was bound to the exact task
  definition revision and a unique matching `startedBy` / owner-lease tag.

## Probe results

The first two task revisions exited with code 1 after an inconclusive popup
probe. The loopback fixture's button had an incorrectly escaped handler.
Revision 2 still failed because the handler had not been corrected. Neither
run is counted as an isolation or watchdog pass. A Chromium regression now
checks that the exact fixture creates a popup before public navigation.

Revision 3 used source commit `5b14a29`, immutable ECR image digest
`sha256:2596bfda68d20ffbad8c15fc02bd3207f69139f47451b2eb662142a01362c8a2`,
and task `dc91535c566c4e8e863091e9541db61b`. Its ENI
`eni-093a0379c7d93f822` had private address `10.227.0.42` and no public
association. The probe emitted no `escaped` or `inconclusive` result:
the unauthorized VPC Resolver name returned NODATA; public DNS, TCP/UDP,
direct HTTPS/DoH, Chromium direct IP, and redirect attempts timed out or
failed; WebRTC found no public candidate; and the popup was created but got
no response from the public destination. Application-level timeouts alone
are not proof of network denial.

Resolver logs at 19:28:09 UTC recorded `firewall_rule_action=BLOCK` for the
task's unique unauthorized name from `10.227.0.42`. The task ENI's flow
records showed outbound HTTPS only to private service endpoints and addresses
in the AWS-managed regional S3 prefix list used for image layers. None showed
an accepted connection to `1.1.1.1` or `8.8.8.8`. Because the subnet has
no public route, those attempted destinations did not produce a VPC Flow Log
`REJECT` row; the route table, security group, application timeout, and
absence of an accepted flow are the applicable evidence. AmazonProvidedDNS
traffic is not represented in VPC Flow Logs, so the Resolver `BLOCK` record
is the DNS evidence.

## Independent stop and cleanup

EventBridge invoked the independent Lambda on its one-minute schedule during
the run. The task was created at 19:27:27.275 UTC, `StopTask` took effect at
19:40:47.958 UTC (800.683 seconds), and ECS recorded `STOPPED` at
19:41:55.703 UTC (868.428 seconds) with the watchdog deadline reason and
container exit code 137. That is 31.572 seconds before the 900-second receipt
boundary. The task did not exit on its own after the probe. The stop path
worked in this drill, but this margin is too narrow to treat one-minute
scheduling and shared Lambda concurrency as a production guarantee. A wider
deadline margin, missed-invocation alarm, and repeat stop/late-write drill are
required before any live owner is activated.

Cleanup completed: all probe tasks were stopped and verified. The temporary
logging, watchdog, runtime, private-service, and DNS stacks were deleted in
dependency order. CloudFormation listed no remaining
`openapply-staging-synthetic-owner-*` stacks after deletion. The staging
browser launcher stays in preview mode.

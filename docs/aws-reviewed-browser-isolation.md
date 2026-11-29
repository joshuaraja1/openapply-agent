# Reviewed browser network isolation (inactive staging slice)

Issue [#314](https://github.com/joshuaraja1/openapply-agent/issues/314)
requires the browser task to be unable to bypass a trusted, one-send capture
service. The existing preview subnet has a NAT default route. A private IP and
`AssignPublicIp: DISABLED` do not prevent direct outbound HTTPS from that task.

`deploy/aws/reviewed-browser-isolation-staging.yaml` creates a separate subnet
with an associated route table that has **no internet default route** and a
task security group with explicit egress only to private AWS endpoints and the
regional S3 prefix list. It is disabled by default and has not been deployed.
ECR API, ECR Docker, CloudWatch Logs, and Lambda interface endpoints plus an S3
gateway endpoint cover the reviewed image pull, logging, and exact artifact
broker invocation. The task role still limits Lambda invocation to the exact
broker. Its security group has no employer internet route. The launcher now
requires distinct subnet and security group IDs for a permitted real run; it
cannot silently reuse the preview NAT inputs.

The S3 gateway endpoint policy permits only `GetObject` on AWS's regional ECR
layer bucket. This prevents that endpoint from becoming a generic presigned
S3 upload path; a broad S3 endpoint policy would permit data exfiltration even
without the task's own S3 IAM grant. AWS service endpoints and the future
trusted gateway still need separate data-flow review; this is not a complete
exfiltration boundary.
This policy also blocks the browser task from reading or writing candidate
artifacts directly in S3. A later trusted artifact transfer service must
provide those bytes without widening this endpoint to arbitrary S3 access.

**This is an isolation drill, not a usable employer browser network.** The
task cannot load a Greenhouse page in this subnet. Before a real run, deploy a
separately trusted browser owner or HTTP gateway that is the only allowed web
egress destination. It must enforce reviewed navigation and method policy,
block page-script/background submissions, and hand the one final POST to the
capture service. The browser task must not be able to invoke the capture
service with a browser-chosen destination or forge its receipt. A mere
Playwright route or proxy environment variable is bypassable by a compromised
task. Do not attach a NAT route or broad 443 egress to make pages load.
The proposed separate-service network, IAM, and receipt boundary is specified
in [the trusted browser gateway design](trusted-browser-gateway-design.md).

Before any staging enablement, verify the VPC has DNS support/hostnames, CIDR
and subnet availability, endpoint private DNS conflicts, endpoint policies,
the regional S3 prefix list ID, and the task image's ECR layer source. The
template creates four interface endpoints with hourly and transfer charges.
Prefer a short disposable drill and budget alert. VPC endpoint restrictions
and IAM should be reviewed independently. The security group cannot block
queries to AmazonProvidedDNS; DNS is not proof that HTTPS is reachable.

After deploying a disposable isolation stack, configure and deploy the launcher
with its reviewed subnet and security group outputs while keeping
`EnableReviewedGreenhouseRuns=false`. Then run the read-only preflight against
the actual AWS resources before any activation:

```sh
node scripts/aws-reviewed-network-preflight.mjs us-east-1 ISOLATION_STACK PREVIEW_EGRESS_STACK PREVIEW_BROWSER_STACK LAUNCHER_STACK
```

It compares the isolation outputs to both the preview and the **deployed
launcher stack and Lambda environment**, then inspects the subnet's explicit
route table, task security group, and S3 endpoint policy. It rejects any extra
route or egress rule. If the launcher switch is activated, the command requires
a sixth `RUNNING_REVIEWED_TASK_ARN` argument and verifies that task's actual
ENI subnet, VPC, security group, public IP, and task revision. With no running
reviewed task it reports failure, never a release pass. A passing preflight
must be repeated after any network change. It is an operator gate only: the
launcher does not inspect EC2 state at task launch, so route or rule drift
after preflight is still a blocker for real submission. Keep
`EnableReviewedGreenhouseRuns=false` until that launch-time attestation or
equivalent immutable network control exists.

Release proof obligations:

1. Inspect the **deployed** task ENI and assert its subnet and security group
   match the isolated stack outputs, and differ from preview NAT resources.
2. Inspect the **deployed** route table and egress rules: no `0.0.0.0/0` or
   `::/0` route and no CIDR-wide outbound rule. Fail closed if the VPC has
   another reachable proxy, peering, transit route, or mutable endpoint policy.
3. From a disposable task using the production image, prove ECR pull, logs,
   broker invocation and an outbound direct employer HTTPS attempt: the first
   three work and the direct attempt fails. Observe task ENI flow logs.
4. After a reviewed gateway exists, test that page navigation works while a
   page-script `fetch`/form POST and raw task HTTPS POST cannot reach the
   employer. Prove the trusted capture service sends at most once across crash
   and redelivery, and writes only exact-job response evidence.

AWS references: [Fargate task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html),
[CloudFormation security group egress defaults](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-securitygroup.html),
[ECR private endpoint requirements](https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html).

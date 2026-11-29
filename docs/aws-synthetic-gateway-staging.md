# Synthetic private gateway staging slice

`deploy/aws/synthetic-gateway-staging.yaml` defines a **disabled-by-default**
private drill service. It is a separate Fargate task with its own role, ENI,
security group, and internal ALB. The reviewed browser security group gets one
egress rule to that listener on port 8080. The gateway task has no job-seeker
data, employer egress, DynamoDB, S3 write, or employer POST capability.

The tiny image in `cloud/Dockerfile.synthetic-gateway` serves an authenticated
`GET` or `HEAD` at `/synthetic/fixture` and a health check. The fixture explicitly
states `employerSubmission: false`. Every other method or path is rejected.
The drill token is a dedicated Secrets Manager value, never a candidate token.
The same image has a one-shot client command. A separate disposable task
definition injects the gateway's private ALB address and that dedicated token,
and uses the **reviewed browser security group** and isolated task subnet. It
checks unauthorized GET is rejected, authenticated GET/HEAD succeed, and POST
is rejected. The existing browser task and launcher do not receive the token.
HTTP on port 8080 is suitable only for this fake fixture. The production
gateway needs TLS, a trusted run-scoped capability, a vetted upstream fetcher,
one-send claim, encrypted receipt capture, and independent response verifier.

Before enabling the stack, provide:

- The staging ECS cluster ARN and an image URI pinned to a SHA-256 digest in
  the `openapply-staging-synthetic-gateway` ECR repository. Build it in AWS
  with `deploy/aws/synthetic-gateway-image-build-staging.yaml` from a source
  archive containing a `SOURCE_REVISION` file with the reviewed 40-character
  Git SHA. Supply the archive's measured SHA-256 to the stack; its inline,
  trusted buildspec downloads that exact S3 key, verifies the archive bytes
  before extraction, and checks `SOURCE_REVISION` before building. The S3
  key includes both the Git SHA and archive SHA-256 under
  `synthetic-gateway/`. Its CodeBuild role can read only that object and push
  only to this repository. Confirm the ECR digest and use the
  digest URI, never a mutable tag, in the gateway stack.
  Package only the reviewed Dockerfile and two synthetic gateway scripts from
  that exact commit, plus a `SOURCE_REVISION` file containing its full SHA.
  Record the resulting zip's SHA-256, upload it to the staging code bucket at
  `synthetic-gateway/source-<git-sha>-<archive-sha256>.zip`, and pass those
  same values as `SourceRevision`, `SourceSha256`, and `SourceKey`.
  CodeBuild uses a stack-owned inline buildspec; it never executes a buildspec
  from the uploaded archive.
- Two private ALB subnets in different availability zones, the isolated task
  subnet as **`ReviewedTaskSubnetId`**, a separately selected gateway task
  subnet, reviewed browser security group, existing private AWS endpoint
  security group, and regional S3 prefix list ID. The task subnet's route
  table must already have the narrowly scoped ECR layer S3 endpoint route.
  Existing ECR API, ECR Docker, and Logs interface endpoints must be reachable
  from that subnet. The template adds a Secrets Manager interface endpoint.
- A new random, printable token (at least 32 characters, with no whitespace or
  trailing newline) in a dedicated Secrets Manager secret. For example, pipe
  `openssl rand -hex 32 | tr -d '\n'` directly to the AWS CLI's
  `--secret-string file:///dev/stdin`; never print the token. The gateway and
  client reject whitespace before serving or requesting the fixture. The
  template grants the execution role read of only that ARN. If
  a customer-managed KMS key encrypts the secret, its key policy and a narrow
  `kms:Decrypt` grant must be added before deployment.

Start with `EnableSyntheticGateway=false`; inspect a change set and the
deployed route tables, endpoint policies, SG edges, task image digest, and
`AssignPublicIp=DISABLED` before enabling it for a disposable drill. The
current launcher still uses the preview task and one-slot ceiling. This stack
does not switch the launcher to the reviewed task, issue a real permit, or
allow an employer application. After a disposable drill, return the gateway
stack to disabled to stop its standing ALB and Fargate cost.

Before starting the disposable client, run the read-only deployed topology
preflight. It compares the gateway stack's client subnet and group against the
reviewed isolation stack outputs, then checks the actual EC2 subnet, exact
NAT-free route table, and four allowed security-group egress rules:

```text
AWS_REGION=us-east-1 node scripts/aws-synthetic-gateway-preflight.mjs \
  <reviewed-isolation-stack-name> <synthetic-gateway-stack-name>
```

The existing reviewed-launcher preflight intentionally expects the original
two egress rules and will reject the temporary gateway edges. Do not activate
the reviewed real-submission launcher during this drill. Remove the temporary
gateway stack before returning to the regular reviewed-network preflight.

After that proof, wait for `GatewayService` to be healthy, then use
the stack output `SyntheticDrillClientTaskDefinitionArn` in `aws ecs run-task`
with the output `DrillClientSubnetId` and `DrillClientSecurityGroupId`:

```text
aws ecs run-task --cluster <staging-cluster-arn> \
  --task-definition <synthetic-drill-client-task-definition-arn> \
  --launch-type FARGATE \
  --network-configuration 'awsvpcConfiguration={subnets=[<drill-client-subnet-id>],securityGroups=[<drill-client-security-group-id>],assignPublicIp=DISABLED}'
```

Wait for that one task to stop, require exit code 0, and inspect only the
`Synthetic private gateway drill passed` log line. An exit code 0 verifies the
fake network path, exact token transport, and POST rejection from a task with
the reviewed browser's network policy. It does **not** prove the real browser
image, trusted upstream employer access, or production submission safety.

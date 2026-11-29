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
  the `openapply-staging-synthetic-gateway` ECR repository. Build with
  `docker build -f cloud/Dockerfile.synthetic-gateway -t IMAGE .`.
- Two private ALB subnets in different availability zones, the isolated task
  subnet, reviewed browser security group, existing private AWS endpoint
  security group, and regional S3 prefix list ID. The task subnet's route
  table must already have the narrowly scoped ECR layer S3 endpoint route.
  Existing ECR API, ECR Docker, and Logs interface endpoints must be reachable
  from that subnet. The template adds a Secrets Manager interface endpoint.
- A new random token (at least 32 characters) in a dedicated Secrets Manager
  secret. The template grants the execution role read of only that ARN. If
  a customer-managed KMS key encrypts the secret, its key policy and a narrow
  `kms:Decrypt` grant must be added before deployment.

Start with `EnableSyntheticGateway=false`; inspect a change set and the
deployed route tables, endpoint policies, SG edges, task image digest, and
`AssignPublicIp=DISABLED` before enabling it for a disposable drill. The
current launcher still uses the preview task and one-slot ceiling. This stack
does not switch the launcher to the reviewed task, issue a real permit, or
allow an employer application. After a disposable drill, return the gateway
stack to disabled to stop its standing ALB and Fargate cost.

For the disposable drill, wait for `GatewayService` to be healthy, then use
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

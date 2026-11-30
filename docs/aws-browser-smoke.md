# AWS browser staging task

`cloud/aws-browser-smoke.yaml` defines **on-demand diagnostic tasks**, not a job
application worker. It has no ECS service, schedule, applicant-data permissions,
queue consumer, persisted candidate browser session, exposed port, or public IP configuration. The
image command renders a local HTML page and exits. Its task role is absent; its
execution role can only pull the staging ECR image and write smoke logs.

The image comes from draft PR #207. Deploy this template first with only the
VPC ID; that creates the private ECR repository but **no task definition**.
Build and push the image, then update the stack with its **digest URI** (not a
mutable tag) as `BrowserImageUri`. Use a private subnet with NAT or the required
VPC endpoints for ECR, S3, and CloudWatch Logs. Run the task manually using
`AssignPublicIp: DISABLED` and the stack's egress-only security group. Creating
the task definition does not start compute; running a Fargate task incurs usage
charges.

The task uses Fargate's default ephemeral storage allocation. AWS documents
`capabilities.drop` with `ALL` as supported for Fargate task definitions, but
the `browser-smoke` task's Chromium rendering path has not been separately
validated in Fargate. The fictional acceptance task ran successfully on
2026-11-30, as documented below.

Do not use this task to apply to jobs. The Docker CI smoke used writable tmpfs
and a larger shared-memory mount. Fargate does not support those task settings,
so Chromium must be measured in the real Fargate environment before browser
jobs are allowed. The staging task's filesystem is writable for that reason;
it contains no candidate data. Its Linux capabilities are dropped, but this
does not establish a Chromium sandbox. A security review of the browser's
process boundary is required before any untrusted job page is visited.

The production task definition needs a durable single-candidate lease,
encrypted profile restore and checkpoint, an external exact-job submit journal,
tenant-scoped task IAM, cancellation and handoff, and crash/retry tests. Keep
submission disabled until those controls pass a live beta.

## One-off fictional A/B acceptance on Fargate

The `fictional-acceptance` task runs the same loopback-only A/B fixture as the
local demo: A pauses for a simulated human challenge while B submits to the
fake employer, the worker exits, and A resumes after reopening its encrypted
local state. Both fake submissions must occur once. This task has **no task
IAM role**, no queue or applicant storage bindings, no public IP, and fixed
`OPENAPPLY_SUBMISSION_MODE=disabled`. It cannot test a real employer or a
multi-task shared cloud journal. Its execution role only pulls the reviewed ECR
image and writes CloudWatch logs.

First merge/review the image and task-definition changes and wait for the
`browser-image` and `cloudformation` GitHub checks to pass. Push that exact
reviewed image to the staging ECR repository and obtain its immutable digest
URI (`...amazonaws.com/openapply-staging-browser@sha256:<64 hex>`). Update the
existing smoke stack in `us-east-1` with the reviewed template and digest:

```sh
export AWS_REGION=us-east-1
export OPENAPPLY_BROWSER_IMAGE_URI='<reviewed ECR image digest URI>'
aws cloudformation update-stack \
  --stack-name openapply-staging-browser-smoke \
  --template-body file://cloud/aws-browser-smoke.yaml \
  --parameters \
    ParameterKey=Environment,UsePreviousValue=true \
    ParameterKey=VpcId,UsePreviousValue=true \
    ParameterKey=BrowserImageUri,ParameterValue="$OPENAPPLY_BROWSER_IMAGE_URI" \
  --capabilities CAPABILITY_IAM
aws cloudformation wait stack-update-complete \
  --stack-name openapply-staging-browser-smoke
```

Updating the stack registers a task definition but starts no browser compute.
Use an existing private subnet with NAT or the ECR, S3, and CloudWatch Logs
endpoints. The diagnostic script performs a read-only task-definition preflight
by default. **Only its `--run` option starts one billed Fargate task**:

```sh
export OPENAPPLY_PRIVATE_SUBNET_ID='<existing private subnet ID>'
bash scripts/aws-fictional-acceptance-drill.sh \
  openapply-staging-browser-smoke "$OPENAPPLY_PRIVATE_SUBNET_ID"
bash scripts/aws-fictional-acceptance-drill.sh \
  openapply-staging-browser-smoke "$OPENAPPLY_PRIVATE_SUBNET_ID" --run
```

The script checks 0 RUNNING and 0 PENDING tasks before launch, starts exactly
one task, requires exit code 0 and CloudWatch evidence for A/B recovery and
one fake Submit per application, then verifies the cluster returned to 0/0.
It stops its own task on failure or a 10-minute timeout. Typical startup time
for an untested image may vary; allow up to 10 minutes of task runtime plus AWS
stop/log propagation. Inspect stopped task reasons and the
`/openapply/staging/browser-smoke` CloudWatch group if the proof fails. Do not
raise the production submission gate based on this fictional fixture.

The one-off fictional drill passed on 2026-11-30. See
`docs/aws-fictional-acceptance-evidence-2026-11-30.md` for the immutable image,
task, CloudWatch evidence, cleanup, and the precise limit: worker subprocesses
restarted within one Fargate task, while cross-task recovery remains unverified.

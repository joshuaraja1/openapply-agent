# Disabled staging owner-material broker skeleton

`deploy/aws/owner-material-broker-staging.yaml` is disabled by default.
CloudFormation validation succeeds, but the stack has **not** been created.
Its material ECS task role can invoke only the two material-broker POST methods
and the exact Greenhouse-read GET/HEAD methods on two distinct private,
AWS_IAM-protected APIs. It has no direct DynamoDB, S3, KMS, or Secrets Manager
permission. A separate Lambda broker role is limited to the staging ledger
and entitlement tables, exact artifact bucket prefixes, exact KMS key ARN,
and one signing secret ARN. The task accepts only an image digest; the ECR
account, region, and `openapply-staging-browser` repository are derived from
the stack, matching the execution role's pull grant. The Lambda code
parameter pins an S3 object **version**, but
CloudFormation does not compare its bytes with a supplied digest. A reviewed
build attestation and out-of-band SHA-256 comparison are required before an
activation change set. The task is an isolated non-root Fargate process
with a read-only root and private scratch volume. A dedicated task security
group has separate explicit outbound 443 grants to the material broker API endpoint
and caller-supplied Greenhouse read endpoint security group,
existing private ECR API/DKR and CloudWatch Logs endpoint security group,
and the regional S3 prefix list for ECR layers. The referenced bootstrap
endpoint security group must be the private endpoint group, and the task
subnet's route table must have no NAT or Internet Gateway path; neither
network fact is established by template validation. DNS behavior and any
Fargate platform endpoint requirements must be verified in staging before
activation. The existing Greenhouse-read execute-api endpoint already owns
private DNS for this VPC. The new broker endpoint disables private DNS and
uses its endpoint-specific `api-id-vpce-id` hostname, so stack creation does
not attempt to attach a conflicting private DNS zone. A cloud DNS and routing
probe must confirm that each hostname reaches its own endpoint. The template grants no
`RunTask` or `PassRole`; a separately reviewed launcher must pin the task
definition revision and roles. Its network subnets, endpoint policy, logging,
and code artifact must be reviewed before any stack creation. The broker
Lambda's private subnet must have working private DynamoDB, S3, KMS, and
Secrets Manager endpoint routes plus CloudWatch Logs delivery. This template
does not create or prove those routes; activation is blocked until a staging
network test establishes them without public NAT. API Gateway
request/response body tracing is disabled. The `/sign/{candidateId}/{runId}`
contract must return one bounded Ed25519 signature only. No private route is
permitted to return a reusable signing key or its PEM encoding.

The material task requires **two different private API URLs and VPC endpoint
IDs**. The template supplies `OPENAPPLY_PRIVATE_READ_*` from the reviewed
Greenhouse reader parameters and `OPENAPPLY_PRIVATE_BROKER_*` from its own
broker resources. The reader's existing VPC endpoint policy, API resource
policy, and Lambda identity checks currently authorize only the earlier
reviewed owner-read task. The new material-task IAM and security-group rules
therefore do not establish working read connectivity. A separately reviewed,
exact material-task authorization change and a cloud connectivity test are
required before activation. The template remains disabled and unprovisioned.

`handleAwsOwnerMaterialBrokerRead` is a narrow, real AWS adapter wrapper for
the first operation: an exact approved-profile read. It strongly loads the
owner task, deletion, lease, run, consent, permit, browser task, reviewed
action, official lead, and unconfirmed submit intent; it also requires paid
access. It uses the existing candidate vault to decrypt the approved profile
and zeroes its plaintext buffer after a bounded response. Fake AWS adapter
tests cover a valid read, lease rotation, deletion, wrong profile, and
disabled write operation. The request boundary in PR #440 derives ECS task
identity from API Gateway IAM context and rejects malformed operation JSON.

The template's Lambda ZIP and `index.handler` are deliberately absent. This
code is **not an AWS deployment**. The owner task CLI in PR #439 still uses
direct AWS SDK data ports; PR #442 moves signing behind a per-signature broker
but is separately stacked. Neither version can safely run under this restricted
task role until the brokered data operations and signature-only Lambda handler
are joined and tested. Before enabling, add short task-stop and egress controls,
then run a staging crash/deletion drill. No employer POST or real job seeker
data was used.

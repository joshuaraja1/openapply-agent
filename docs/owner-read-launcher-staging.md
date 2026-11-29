# Dedicated owner read launcher (staging)

Status: **not deployed, disabled by default**. The owner-read task is separate
from the browser application task. Its sole permitted operation is one signed
GET for the exact Greenhouse posting through the private read API; it hashes
the returned HTML and exits. This is a connectivity drill, not form capture or
an employer submission.

`deploy/aws/reviewed-owner-read-task-staging.yaml` defines an immutable-image
ECS task with its own role. That role has no direct ledger, artifact, broker,
KMS, Lambda, or provider signing-key access. The private read stack attaches
an exact GET/HEAD `execute-api:Invoke` policy to this role and independently
authenticates its IAM session and VPC endpoint. The browser task's role cannot
use the read route. The owner task starts in an isolated subnet without a
public IP. Its security group must reach only the private API endpoint and
required image/log endpoints, as validated by a separate network preflight.

`deploy/aws/owner-read-launcher-staging.yaml` provisions an operator-only
Lambda when `ProvisionOwnerReadLauncher=true`; the separate
`EnableOwnerReadLaunch` switch defaults to `false`. It grants only the reviewed
ECS task definition, exact cluster task control, pass-role for the owner task
and execution role, and the two staging tables needed for admission. There is
no public API or automatic launch caller. Once provisioned, a one-minute
EventBridge sweep invokes only `{ "action": "sweep" }`, including while new
launches are disabled. The Lambda code ZIP must be
reviewed, uploaded as an immutable S3 version, checked against its SHA-256
using `scripts/aws-trusted-read-code-preflight.mjs`, and matched in the change
set before provisioning. The CloudFormation SHA parameter records the review
but does not itself check object bytes.

The trusted launcher reads the current run, consent, lease, dispatch, one-run
operator permit, exact official lead, and stable paid entitlement before
reserving. A DynamoDB transaction then conditionally checks the mutable run,
browser task, consent, dispatch, lease, permit, deletion marker, and absence of
submit intent while atomically placing one `OWNER_TASK#<run>` reservation and
the single staging owner slot. It uses one deterministic ECS client token and
`startedBy` marker. A retry uses the same token; ambiguous RunTask results
keep the slot reserved. The task is unable to read until a second conditional
transaction records its exact task ARN as `started`. If authorization changes
after RunTask, the launcher requests StopTask and leaves the reservation for
reconciliation. The private reader rechecks the row and current paid/consent
state before and after its fetch. The owner row expires after 600 seconds.

Revocation, deletion, and timeout must call `stopOwnerReadTask` repeatedly
until ECS reports `STOPPED`; only then is the slot released. A reserved row
without a known task is reconciled through ECS `startedBy`; if ECS state is
ambiguous, the slot remains fenced. Disabling new launches does not disable
stop/reconciliation. The scheduled sweep checks current admission and task
expiry, requests stop on revocation/expiry, and retries until the slot can be
released. The operator-only `stop-candidate` action is the explicit deletion
barrier; set the `DELETED` reservation fence first, then call it. The one
global active slot identifies the only task that can still run. Historical
stopped `OWNER_TASK` rows remain as relaunch tombstones and are never scanned
by the deletion barrier. A `pending` result must block deletion and be
retried. The onboarding deletion Lambda has a disabled owner-stop bridge.
Provisioning requires a reviewed change set with
`EnableDeletionOwnerReadStop=true` and the exact `OwnerReadLauncherArn`, plus a
stopped-task and retry drill. The owner launcher must remain unprovisioned
until that integration is reviewed and deployed. No job seeker data
may be erased while an owner task is running or its launch outcome remains
ambiguous.

## Deployment and evidence gates

1. Prove the isolated subnet and security group deny direct employer sockets,
   DNS escape, WebRTC, and access to the browser task's state. Record the
   CloudFormation stack outputs and exact task/role/endpoint IDs.
2. Review and pin the task image digest and Lambda ZIP object version/digest;
   compare a read-only change set. Keep both switches off initially.
3. Run a synthetic fixture with two job seekers, duplicate launch requests,
   lost RunTask reply, permit/consent revocation, stopped task, and deletion.
   Verify one task per run, one staging owner slot, no leaked task, and no
   released slot before ECS confirms stop.
4. Only after the above, run a consented **read-only** exact-posting check.
   Capture Lambda and ECS evidence without logging HTML, cookies, tokens,
   profile files, or candidate artifacts. Leave employer POST disabled.

The next implementation is the trusted caller that invokes this
operator-only Lambda for a reviewed application run. The owner
task currently hashes and discards HTML; an approved bounded form/embed read
and in-memory browser route are still required for actual application work.

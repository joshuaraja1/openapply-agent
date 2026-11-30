# Owner-material task deployment boundary (not provisioned)

The material CLI and private authorization handler are code only. No AWS
task definition, API route, role, secret, or scheduler points to them. Real
submission stays disabled. Do not add material access to the existing
read-only owner task or the browser task.

## Dedicated task and pre-secret gate

Create a separate immutable-image ECS/Fargate task definition and execution
role. The task definition must use the material CLI, its own task role, no
public IP, a private subnet/security group that reaches only the named AWS
interface endpoints, a read-only root, non-root user, bounded scratch space,
and an independent hard-stop deadline. Leave its launch switch and schedule
unset by default. Never pass the private signing PEM in task overrides.

The launcher must allow `ecs:RunTask` on **only** the pinned material task
definition revision and cluster, and `iam:PassRole` on **only** its task and
execution roles with `iam:PassedToService=ecs-tasks.amazonaws.com`. It must
create a strongly consistent `OWNER_TASK#<run>` row with purpose
`provider-material`, exact task ARN, task definition ARN, role ARN, candidate,
run, lease token, and short expiry before the task is authorized. A failed
task-start reconciliation must revoke that row. Browser tasks must have no
`RunTask` or `PassRole` permission for this task.

The material task role should have only:

* `execute-api:Invoke` on the one private `POST
  /staging/owner-material/authorize/{candidateId}/{runId}` method ARN and the
  exact private Greenhouse read methods needed for the run;
* `lambda:InvokeFunction` on one future owner-material broker ARN, if that
  broker uses Lambda. Do not grant broad Lambda invoke.

The **private authorization broker role alone** may call
`secretsmanager:GetSecretValue` on one exact signing secret ARN under
`openapply/staging/owner-material/`, plus strongly consistent `dynamodb:GetItem`
for the run ledger. It must never return a key before exact task and lease
authorization. The material task role must have **no direct Secrets Manager,
DynamoDB, S3, or KMS grant**. API Gateway execution logging must not capture
request headers or the key-bearing response body; application logging must
not capture either. The key response uses TLS, no-store, and a bounded body.

Its execution role may pull the pinned ECR image and write only its own
CloudWatch log group. Set short log retention; logs contain generic outcome
lines and no applicant facts, tokens, artifact names, or secret material.
Private API Gateway must require `AWS_IAM`, the exact VPC endpoint resource
policy, and the dedicated task role. The handler in
`src/cloud/private-owner-material-authorization.ts` reads the strongly
consistent `OWNER_TASK#run` row and compares the API Gateway IAM session's
task ID, exact task ARN, definition, role, lease, and expiry, then fetches the
pinned secret. A matching ECS
metadata response alone is insufficient. Any denial must occur **before**
`GetSecretValue`. The material service rechecks the current run after this
probe, since authorization may change between the probe and issuance.
The broker also strongly checks `DELETED`, `LEASE`, `RUN#run`,
`CONSENT#run`, `REAL_SUBMISSION_PERMIT#run`, `REVIEWED_FORM_ACTION#run`, the
browser `TASK#run`, the official `LEAD#leadId/VERIFIED` row, and the exact-job
submit intent before reading the key. Permit job and lead must
match both RUN and OWNER_TASK; its reviewed browser task definition must
match TASK, while the separate owner definition matches OWNER_TASK. A
task whose owner row lingers after lease rotation or deletion is denied.
An expired or closed lead, expired reviewed action, or exact-job confirmed
receipt also denies key release.
These separate reads cannot remove every race after key release. The current
reusable Ed25519 key stays in the task's memory until exit, so **do not enable
this path for real submissions**. Production should move attestation signing
behind a broker operation that rechecks the run for each signature and never
returns reusable private key material to the task.

## Per-run data access still needs a broker

The current service constructor uses ambient AWS SDK credentials for the
ledger, artifact bucket, and KMS key. Granting those directly to a shared ECS
task role would let one compromised task read or write another job seeker's
data. Therefore the CLI must **not be activated** with direct broad
DynamoDB/S3/KMS permissions. Add a broker that authenticates the task ARN
against the active registry and binds the exact candidate/run/lease before
minting scoped credentials or proxying individual operations. The broker
must recheck deletion, paid entitlement, consent, reviewed action, one-run
permit, lead identity, and absence of a confirmed receipt at each irreversible
step. It must fail closed on an expired lease or registry row.

The minimum per-run operations needed by the current material service are:

| Store | Scoped operations |
| --- | --- |
| Run ledger | Strong `GetItem` for this candidate/run and lead; conditional `PutItem`, `UpdateItem`, and transaction condition checks for this run and its provider-material attempt only. |
| Entitlements | `GetItem`/`Query` for this one candidate's active plan and conditional checks used by the commit transaction. |
| Candidate artifact bucket | `GetObject` for this candidate's approved profile and this run's provider inputs/PDFs; create-only `PutObject` for `candidates/<candidate>/runs/<run>/provider-inputs/*` and `.../verified-job-pdfs/*`. No list, delete, or other candidate prefix. |
| KMS | `Decrypt` for approved profile read and `GenerateDataKey` for the two create-only run prefixes, with the exact key ARN and matching `candidateId`/purpose encryption context. |

These are **requirements for a future per-run broker/session policy**, not
permissions to attach to the task role now. A broker implementation must
prove that it cannot be used with a different candidate, run, or lease, and
that a restarted/stale task cannot mint a second capability. Document and
test the resulting task, API, secret, IAM, network, and KMS resources with
CloudFormation validation before provisioning. A controlled staging crash
and deletion drill remains required before any real employer submission.

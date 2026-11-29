# Staging approval artifact recovery

The trusted question approval writer creates a private encrypted S3 object and
then commits a DynamoDB approval. An unknown S3 or DynamoDB response can leave
an orphan object. The recovery scheduler enumerates only expired attempt rows,
claims each one with a two-minute lease, and calls `reconcileApprovalArtifact`.
The first purge is followed by three later passes (after one hour, six hours,
and 24 hours). A committed exact approval is preserved. A failed pass remains
due when its lease expires. The Lambda processes one page of at most 25 rows
per five-minute tick and has reserved concurrency one.

## Prerequisite: sparse ledger index

The existing `openapply-staging-run-ledger` table is owned outside the recovery
stack. Before enabling the recovery Lambda, add a GSI named
`ApprovalRecoveryDueIndex` with `approvalRecoveryPk` (String) as partition key,
`approvalRecoveryDue` (Number) as sort key, and `ProjectionType: INCLUDE` for
`candidateId`, `runId`, `promptId`, `artifactId`, and `recoveryPass` (the table
primary keys are projected automatically). Existing
run, consent, and approval rows do not have these attributes and are absent
from the index. Use the table owner's migration process, wait until the index
status is `ACTIVE`, and verify the key types and projection with
`DescribeTable`. Do not turn on the EventBridge rule before that verification.
The scheduler deliberately has no table scan fallback.

## Rollout

Build `src/hosted/aws-approval-recovery-lambda.ts` into the reviewed Lambda
bundle as `aws-approval-recovery-lambda.cjs`. The standalone
`deploy/aws/approval-artifact-recovery-staging.yaml` stack defaults to both
`EnableApprovalRecovery=false` and `EnableSchedule=false`. Enabling the Lambda
requires the reviewed code bucket/key and private artifact bucket. The role can
query only the due index, read/update candidate rows,
and delete versions only under `candidates/*/question-approvals/*`; it cannot
read answers, issue approvals, or submit applications.

First invoke a scheduled event with the rule disabled against disposable
synthetic attempts, then turn on the rule. Watch only aggregate `due`,
`claimed`, `skipped`, `preserved`, `purged`, `pending`, and `failed` counts.
If `failed` grows, disable the rule and inspect infrastructure errors without
logging answer text, job seeker IDs, or object keys. The worker is separate
from the browser task and cannot enable real employer submission.

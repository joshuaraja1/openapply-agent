# Staging approval artifact recovery

The trusted question approval writer creates a private encrypted S3 object and
then commits a DynamoDB approval. An unknown S3 or DynamoDB response can leave
an orphan object. The recovery scheduler enumerates only expired attempt rows,
claims each one with a two-minute lease, and calls `reconcileApprovalArtifact`.
The first purge is followed by three later passes (after one hour, six hours,
and 24 hours). A committed exact approval is preserved. A failed pass remains
due when its lease expires. The Lambda processes one page of at most 25 rows
per five-minute tick. Conditional attempt leases prevent concurrent invocations
from reconciling the same artifact. Reserved concurrency one is optional when
the account has enough unreserved capacity; staging currently has a quota of 10
and cannot reserve one while preserving Lambda's unreserved minimum.

## Prerequisite: sparse ledger index

The existing `openapply-staging-run-ledger` table is owned by the
`openapply-staging-control-plane` CloudFormation stack, outside the recovery
stack. The reviewed owner-template migration adds a GSI named
`ApprovalRecoveryDueIndex` with `approvalRecoveryPk` (String) as partition key,
`approvalRecoveryDue` (Number) as sort key, and `ProjectionType: INCLUDE` for
`candidateId`, `runId`, `promptId`, `artifactId`, and `recoveryPass` (the table
primary keys are projected automatically). This is the only new index in the
owner-template update. Existing
run, consent, and approval rows do not have these attributes and are absent
from the index. Create and review a CloudFormation change set for the control
plane stack, verify it changes only `RunLedger` in place and adds this one GSI,
then execute it. If the change set proposes replacing the table or modifying
other resources, stop. Wait until the index status is `ACTIVE`, and verify the
key types and projection with the read-only preflight:

```bash
npm run staging:approval-recovery:index-preflight -- --region us-east-1
```

That preflight checks the CloudFormation owner, table state, key types, exact
index keys and projection, and completed backfill. It exits 2 until ready and
does not enable the recovery Lambda. It does not prove that any approval row
exists or that an orphan can be reconciled. Do not turn on the EventBridge rule
before the index verification and disposable crash/redelivery drill.
The scheduler deliberately has no table scan fallback.

For the staging stack, create a named `UPDATE` change set using
`cloud/aws-control-plane.yaml` and the existing `Environment` parameter value.
Inspect `DescribeChangeSet`: only `RunLedger` may be modified, with
`Replacement: False`. Do not execute it if another GSI is being added or
deleted in the same update. Record the change set ID and reviewed Git SHA.
During the update, leave `EnableApprovalRecovery=false` and
`EnableSchedule=false`; the existing preview launcher can continue only after
its normal ledger health checks pass. If CloudFormation rolls back, keep the
recovery rule disabled and inspect the table/index status before trying again.

## Rollout

Build `src/hosted/aws-approval-recovery-lambda.ts` into the reviewed Lambda
bundle as `aws-approval-recovery-lambda.cjs`. The standalone
`deploy/aws/approval-artifact-recovery-staging.yaml` stack defaults to
`EnableApprovalRecovery=false`, `EnableSchedule=false`, and
`EnableReservedConcurrency=false`. Enabling the Lambda
requires the reviewed code bucket/key and private artifact bucket. The role can
query only the due index, read/update candidate rows,
and delete versions only under `candidates/*/question-approvals/*`; it cannot
read answers, issue approvals, or submit applications.

Check the regional Lambda concurrency quota before setting
`EnableReservedConcurrency=true`; AWS requires an unreserved pool to remain.
The staging deployment leaves it false. The EventBridge rule remains disabled
until the disposable crash/redelivery drill and monitoring alarms pass.

First invoke a scheduled event with the rule disabled against disposable
synthetic attempts, then turn on the rule. Each tick emits CloudWatch embedded
metrics in the `OpenApply/Staging` namespace: `ApprovalRecoveryDue`,
`ApprovalRecoveryHasMoreDue`, `ApprovalRecoveryOldestOverdueSeconds`, and
`ApprovalRecoveryFailed`. `HasMoreDue` is 1 when the bounded first page has a
continuation key; it is a saturation signal, not a total backlog count.
`OldestOverdueSeconds` comes from the first item in the due index. Neither
metric requires a second query or a table scan. GSI propagation can delay
visibility briefly, so treat these as operational signals, not proof of zero
pending artifacts.

Before enabling the schedule, create alarms for `HasMoreDue=1` on three
consecutive five-minute periods, `OldestOverdueSeconds>900` on three periods,
any sustained nonzero `Failed`, and any Lambda `Errors` (for query or setup
failures that occur before metric emission). A saturated page means a five-minute
schedule can process at most 300 attempts per hour; stop increasing approval
traffic until the backlog clears or a separately reviewed capacity change is
made. If `Failed` grows, disable the rule and inspect infrastructure errors
without logging answer text, job seeker IDs, or object keys. The worker is
separate from the browser task and cannot enable real employer submission.

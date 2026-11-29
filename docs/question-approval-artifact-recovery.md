# Ambiguous question-approval artifact recovery

`DynamoQuestionApprovalStore` remains unwired. It now writes a durable,
run-and-prompt-scoped attempt row before creating the encrypted answer object.
The final DynamoDB transaction condition-checks the attempt deadline and owner,
deletes that attempt, and creates the approval row. A success therefore leaves
only a referenced object; a definite failed condition purges the losing object.

A timeout or process crash after the encrypted write is ambiguous. In that
case the attempt row remains with the exact artifact ID. A trusted scheduled
reconciler may call `reconcileApprovalArtifact` after its 15-minute deadline.
It first moves the attempt out of `pending`, which prevents a late approval
transaction from committing. It then consistently reads the exact approval
row. An active row referencing the same object preserves it; an absent,
revoked, or differently referenced row causes idempotent object purging.
The attempt stays in `reconciling` so later sweeps can remove an object that
arrives late after an ambiguous S3 write. No other candidate artifact prefix
is enumerated or deleted.

The optional trusted scheduler and IAM policy are described in
`approval-artifact-recovery-staging.md`. They remain disabled and require a
sparse ledger index migration and an AWS crash/redelivery drill before use.
The scheduler repeats a successful orphan purge three times over the next
31 hours, then removes the row from the due index; the attempt tombstone
remains. This interval exceeds the original writer's 15-minute deadline but
still needs live staging validation. A retry of the same prompt while an
attempt row remains fails closed; the job seeker must receive a newly
captured prompt identity. No live submission or approval route is enabled.

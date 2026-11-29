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

The caller must be a trusted scheduler that enumerates attempt rows for the
same job seeker and repeats reconciliation until the original writer and
object-store request are quiescent. That scheduler, its IAM policy, and an AWS
crash/redelivery drill are **not implemented here**. Attempts are deliberately
permanent until a separately reviewed retention policy proves it can safely
stop repeated sweeps. A retry of the same prompt while an attempt row remains
fails closed; the job seeker must receive a newly captured prompt identity.
No live submission or approval route is enabled by this change.

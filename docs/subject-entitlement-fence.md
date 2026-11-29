# Subject paid-access revision fence

The trusted Greenhouse one-send claim now requires a reconciler revision row at
`SUBJECT#<subjectId>/ACCESS_STATE` in the entitlement table. Every paid
replacement in `DynamoBillingStore` advances that revision in the **same
transaction** as its entitlement changes. The capture binding reader reads the
revision before and after its paginated, strongly consistent entitlement query;
an absent or changed revision fails closed. The final one-send transaction
condition-checks both the selected paid entitlement and the captured revision.
A different paid-row replacement between reader and claim therefore cancels
the send, even if the selected row itself did not change.

The revision row is not backfilled by this code. Existing accounts cannot
obtain a capture binding until the scheduled Stripe reconciler refreshes their
paid projection. Free grants remain eligible for other product paths, but real
employer sending from a free grant is refused because no trusted grant writer
currently advances this revision. Any future entitlement writer must advance
the same row transactionally before it can participate in real submission.

This slice is still **unwired**. It does not authorize an employer POST or
deploy capture infrastructure. It relies on IAM keeping paid entitlement
writes scoped to the reconciler; an AWS administrator or out-of-band writer
can bypass the application-level version discipline. The subject revision
does not make the external employer POST atomic with payment changes after the
claim. Keep real submission disabled while the manifest, egress, receipt, and
provider validation gates remain open.

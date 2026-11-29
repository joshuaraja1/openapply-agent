# Durable employer send claim

`DynamoTrustedOneSendClaim` implements the one-send claim port of the unwired
trusted employer POST contract. It makes one DynamoDB transaction that checks
the job seeker's deletion marker, exact run/job, the started reviewed task,
the still-launched dispatch, current run consent, lease
owner and expiry, approved permit, reviewed form action, official lead, and
reserved submit intent. It also condition-checks the exact canonical hosted
entitlement row selected by the trusted binding reader in the separate
entitlement table. The row's full record must still match, and the selected
record must be eligible at claim time. A concurrent revocation or replacement
of that row cancels the claim. It then creates `EMPLOYER_SEND#<runId>` only if that
record does not already exist. The claim has no TTL and is never released.
A timeout after the claim therefore requires reconciliation and cannot grant
a second automated employer POST.

The permit, form-action, lead, and submit-intent checks bind the same job,
reviewed posting fingerprint, reviewer identities, lease, and reserved receipt ID.
The permit and form action must still be current, with lifetimes no longer than
900 seconds. A changed task, dispatch state, lead version, or destination aborts the claim.
The adapter is not wired to an AWS
sender, browser route, or deployment.

On November 29, 2026, a disposable two-table DynamoDB drill in staging used
synthetic rows only. Revocation of the selected entitlement before claim
returned false with no send row. Restoring that exact row allowed one claim;
a repeat claim returned false and left one send row. The drill made no employer
request, and both temporary tables were deleted afterward. This drill predates
the subject revision condition and must be repeated before deployment.

The claim now checks the exact selected paid row **and** the reconciler's
subject revision; a paid replacement of a different row advances that
revision. The reader fails closed without a stable revision. Free grants are
not accepted for real sending until a trusted grant writer participates in
this revision protocol. See `docs/subject-entitlement-fence.md`. This remains
unwired, along with enforced browser egress,
trusted form-data comparison, a provider response parser, and controlled AWS
crash tests. The current path must remain disabled.

The external TLS POST cannot be part of the DynamoDB transaction. A consent
or payment change after the claim but before the network send remains a separate
timing window. A future sender must transmit immediately under a short deadline,
must not retry after an ambiguous result, and must record this boundary in its
reviewed consent policy. This adapter does not make network I/O atomic.

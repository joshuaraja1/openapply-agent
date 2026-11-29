# Durable employer send claim

`DynamoTrustedOneSendClaim` implements the one-send claim port of the unwired
trusted employer POST contract. It makes one DynamoDB transaction that checks
the job seeker's deletion marker, exact run/job, the started reviewed task,
current run consent, lease
owner and expiry, approved permit, reviewed form action, official lead, and
reserved submit intent. It then creates `EMPLOYER_SEND#<runId>` only if that
record does not already exist. The claim has no TTL and is never released.
A timeout after the claim therefore requires reconciliation and cannot grant
a second automated employer POST.

The permit, form-action, lead, and submit-intent checks bind the same job,
reviewed posting fingerprint, reviewer identities, lease, and reserved receipt ID.
The permit and form action must still be current, with lifetimes no longer than
900 seconds. A changed task, lead version, or destination aborts the claim.
The adapter is not wired to an AWS
sender, browser route, or deployment.

Billing access is currently read from multiple entitlement rows in a separate
table. The binding reader can check paid access immediately before this
transaction, but the transaction cannot atomically fence a concurrent billing
revocation without a materialized access version or equivalent conditional
row. That remains a production gate, along with enforced browser egress,
trusted form-data comparison, a provider response parser, and controlled AWS
crash tests. The current path must remain disabled.

The external TLS POST cannot be part of the DynamoDB transaction. A consent
or payment change after the claim but before the network send remains a separate
timing window. A future sender must transmit immediately under a short deadline,
must not retry after an ambiguous result, and must record this boundary in its
reviewed consent policy. This adapter does not make network I/O atomic.

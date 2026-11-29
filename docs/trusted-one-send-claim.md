# Durable employer send claim

`DynamoTrustedOneSendClaim` implements the one-send claim port of the unwired
trusted employer POST contract. It makes one DynamoDB transaction that checks
the job seeker's deletion marker, exact run/job, current run consent, lease
owner and expiry, approved permit, reviewed form action, official lead, and
reserved submit intent. It then creates `EMPLOYER_SEND#<runId>` only if that
record does not already exist. The claim has no TTL and is never released.
A timeout after the claim therefore requires reconciliation and cannot grant
a second automated employer POST.

The permit, form-action, lead, and submit-intent checks bind the same job,
reviewed posting fingerprint, lease, and reserved receipt ID. A changed lead
version or destination aborts the claim. The adapter is not wired to an AWS
sender, browser route, or deployment.

Billing access is currently read from multiple entitlement rows in a separate
table. The binding reader can check paid access immediately before this
transaction, but the transaction cannot atomically fence a concurrent billing
revocation without a materialized access version or equivalent conditional
row. That remains a production gate, along with enforced browser egress,
trusted form-data comparison, a provider response parser, and controlled AWS
crash tests. The current path must remain disabled.

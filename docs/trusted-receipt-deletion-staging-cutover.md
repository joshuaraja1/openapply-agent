# Trusted receipt deletion staging cutover

Status: **not deployed**. Keep `EnableTrustedCaptureRole=false` and all real
employer submission switches unset. This sequence only exercises synthetic
job seekers and encrypted fixture receipts.

## Read-only baseline, 2026-11-29

- `openapply-staging-employer-attestations` is ACTIVE with a `pk`/`sk` key.
  A paginated DynamoDB count scan returned zero rows and no continuation key.
- `openapply-staging-onboarding` has candidate deletion and scheduled deletion
  retry enabled. Its deployed template has no attestation table parameter yet.
- The trusted receipt stack has no enabled capture role. Its verifier's
  deployed bundle still uses the previous lookup layout. Update the verifier
  bundle before any trusted attestation is written.

## Safe order after independent review

1. Build the onboarding and trusted verifier Lambda bundles from the reviewed
   commit. Publish immutable, digest-named ZIPs in the existing private staging
   code bucket. Record the hashes and the current stack parameters for rollback.
2. Create and inspect a CloudFormation change set for the onboarding stack.
   Supply `EmployerAttestationTableName=openapply-staging-employer-attestations`
   and the new onboarding `CodeKey`; preserve the existing feature flags,
   Cognito settings, ledger, artifact bucket, and ECS cluster. Verify the
   deletion API and retry roles gain only Query/DeleteItem on the attestation
   table and both deletion Lambdas receive its name. Execute the change set.
3. Prove authenticated deletion and scheduled retry still work with an empty
   attestation table. A missing table or denied Query must leave deletion
   pending or fail; it must never report completion.
4. Update only the trusted verifier bundle. Keep
   `EnableTrustedCaptureRole=false`. Its new lookup uses candidate `pk` and
   `RUN#<runId>#RECEIPT#<digest>` `sk`. Verify a missing attestation returns
   `needs_reconciliation`.
5. Seed a disposable synthetic job seeker with one reserved receipt row, one
   exact-job attestation row, and multiple encrypted receipt object versions.
   Start account deletion while a controlled receipt put is held. Assert the
   tombstone commits, no attestation can commit after it, deletion stays
   pending while the 960-second reservation is active, and the scheduled retry
   removes all S3 versions and both attestation rows before reporting complete.
   Check a second synthetic job seeker's rows and objects remain unchanged.
6. Crash the synthetic writer after its S3 put and before attestation, and
   rerun deletion. Assert no second employer POST is attempted, the stale
   receipt is purged after the hold, and malformed reservation expiry leaves
   deletion pending for operator repair. Remove all disposable identities and
   fixtures, retaining the deletion fences.

If a change set or drill fails, leave capture disabled and restore the
previous Lambda code keys and template parameters through a reviewed change
set. Do not remove a deletion fence to make a retry pass. The bounded hold
assumes a capture Lambda with a hard timeout at or below 900 seconds; a
long-lived capture container requires a different writer lease design.

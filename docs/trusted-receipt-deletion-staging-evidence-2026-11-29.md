# Trusted receipt deletion: staging cutover and synthetic race

Date: 2026-11-29 UTC. Reviewed source: `bc4cc1109cba733402ac720d832996048613bc8d` (merged PR #374). Account `205064803661`, region `us-east-1`. **Trusted capture remained disabled; no browser task or employer POST ran.**

## Cutover

The preexisting `openapply-staging-employer-attestations` table was ACTIVE and empty. The deployed trusted receipt stack had no `CaptureEvidenceRole`. The run ledger's pending-deletion index was empty before the change.

The normal repository onboarding template would also have introduced unrelated dormant resources. Instead, a phased template derived from the deployed stack used a separate `DeletionCodeKey`, leaving the shared onboarding Lambda and its integration untouched. The reviewed change set `receipt-deletion-phased-bc4cc11` (`0f3d7bcd-4de6-483f-8d48-f5f22b3a083e`) modified only `DeletionFunction`, `DeletionRetryFunction`, `DeletionLambdaPolicy`, and dynamic references in `DeletionIntegration`, `DeletionRetryRule`, and `DeletionRetryInvokePermission`. The permission was marked conditional replacement, but its `SourceArn` resolved to the same retry rule ARN before execution. Stack status became `UPDATE_COMPLETE`.

Both deletion Lambdas now use the bundle at `staging/receipt-deletion/bc4cc11/80a3d9c9/onboarding.zip` (ZIP SHA-256 `80a3d9c9a283e450243bcfc98cc1c20ece54633444a73ae42b68479f4cdea58a`; Lambda `CodeSha256` `gKPZyaKD5FAkO8/JjMHCDs5UYzREpzrkK2hHn0zepYo=`) and have `EMPLOYER_ATTESTATION_TABLE_NAME=openapply-staging-employer-attestations`. The verifier-only change set `receipt-verifier-code-bc4cc11` (`f2c1a94d-f079-4dc4-b210-1bb59a76acb2`) modified only `VerifierFunction`, without replacement; its bundle is `staging/receipt-deletion/bc4cc11/2d0a0a28/verifier.zip` (ZIP SHA-256 `2d0a0a286f5329e14de11dfb36c2218d1573a6251e238dbd385352d843d521a0`; Lambda `CodeSha256` `LQoKKG9TKeFN4R37NsIhjRVzpiUeI429OFNS2EPVIaA=`). That stack also reached `UPDATE_COMPLETE`.

Afterward, all onboarding physical resource IDs matched the recorded pre-update IDs. The API integration and authorizer JSON, and the deletion retry rule JSON, were byte-identical to their pre-update snapshots. Both updated Lambdas reported `Active` and `LastUpdateStatus=Successful`. No capture role was created.

## Synthetic deletion race

Disposable subject `receipt-deletion-drill-685c5bf7-e419-4560-add2-45667c506f27` mapped through the staging Cognito issuer to candidate `f832b7cf-c0ce-529e-a53d-d9294855cc3b`. A synthetic Greenhouse job identity (`synthetic`, requisition `123456`) and run `ba9160af-93db-41b2-9de5-17fd56be32a7` were written only as local fixture data. The test never opened that URL or sent an application.

The trusted evidence adapter transactionally created `RECEIPT_WRITE#<run>` while its S3 put was held behind a local gate. Account deletion then committed `DELETED` and stayed `pending` while the reservation was active. Releasing the gate wrote one encrypted receipt S3 version under that candidate's exact prefix. A subsequent `attestCreateOnly` was denied by the deletion fence; no attestation row committed.

The local test identity could not assume `CandidatePurgeRole` (`sts:AssumeRole` denied), so it did not directly purge. Once the writer process had exited and the S3 object was visible, the operator advanced **only this disposable fixture's** reservation `expiresAt` and deletion `notBeforeEpoch`/`deletionDue` to a past epoch to simulate elapsed hold time. The enabled scheduled deletion retry completed the purge. Strongly consistent DynamoDB reads found only `DELETED` with `state=complete`; the attestation partition had zero rows. S3 `ListObjectVersions` found zero versions or delete markers under the candidate prefix. The retained deletion fence prevents recreation.

The first manual invocation of the retry Lambda used an invalid event payload and was rejected as expected; the scheduled EventBridge invocation performed the cleanup. No broad IAM grant or live submission switch was changed.

## Limits and rollback

This proves the deployed deletion table binding, late encrypted write barrier, post-deletion attestation rejection, and scheduled version-aware cleanup for one synthetic fixture. It does **not** measure a real 960-second wait, enforce the proposed capture service's ≤900-second hard runtime in a deployed sender, exercise multiple candidates, or establish a real employer receipt. Those are gates before enabling capture.

The immutable previous code keys and pre-update template/parameters were retained locally for rollback. No rollback was needed. If a later cutover fails, restore the previous Lambda code and template through a reviewed change set; keep the `DELETED` fence and capture-disabled state.

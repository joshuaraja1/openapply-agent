# Trusted receipt verifier staging deployment — 2026-11-29

This is a fail-closed staging deployment of the verifier from merged `main`
(`67e1e072a583bd4269b2186ecbefcc45ba53895d`). It does not send an employer
request, invoke itself after a browser click, or enable real submission.

## Package and change set

- Built `npm run build:trusted-receipt-verifier-lambda`; the bundled module
  exports a Lambda `handler`.
- Uploaded the ZIP to the private staging code bucket under
  `staging/trusted-receipt-verifier/3396391953bb4fe4d5c46ea70c5448497c3065859fb3b2794e92ae290947ec44/`.
  Downloading it returned the same SHA-256:
  `3396391953bb4fe4d5c46ea70c5448497c3065859fb3b2794e92ae290947ec44`.
- `aws cloudformation validate-template` passed. Change set
  `verifier-initial-20261129` added exactly one DynamoDB table, one Lambda,
  and one IAM role. Stack `openapply-staging-trusted-receipt-verifier` reached
  `CREATE_COMPLETE`.

## Deployed boundary

- The Lambda `openapply-staging-trusted-receipt-verifier` is active on Node 22.
  It has no Function URL or Lambda resource policy, and no trigger was created.
- Its role can read the attestation and run-ledger tables, conditionally update
  the run ledger, read receipt objects only under the candidate/run receipt
  prefix, and decrypt with the candidate-artifact KMS context. It has no
  attestation-table write permission.
- The attestation table is active, on-demand, encrypted, and has zero items.
  No application role was granted write access to it.
- IAM simulation for the reviewed Greenhouse browser task role returned
  `implicitDeny` for invoking this verifier and for writing the attestation
  table.
- Invoking the Lambda with `{}` returned a `ZodError` for missing IDs.
  Invoking with two disposable UUIDs returned `Run unavailable`. Neither
  invocation confirmed a submission or wrote an attestation.
- The launcher still names the preview task, has a one-task ceiling and empty
  reviewed-Greenhouse task parameters. The preview task's
  `OPENAPPLY_SUBMISSION_MODE` remains `disabled`.

This stack has no always-on compute. The on-demand DynamoDB table has
point-in-time recovery enabled and therefore carries storage/backup charges;
Lambda invocations, S3 code storage, and CloudWatch logs also have usage cost.

## Remaining gate

The attestation table has no trusted employer-response writer and the verifier
has no post-click trigger. It must stay empty until issue #314's one-send
capture path and enforced browser egress boundary are reviewed. Controlled
S3/KMS/Dynamo receipt tests and a consented exact-job employer receipt are
still required before enabling real submission.

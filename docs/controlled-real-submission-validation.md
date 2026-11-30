# First consented Greenhouse staging submission

This procedure is for one named job seeker and one exact employer posting after
that person reviews the application facts and authorizes this submission. It is
not the public autonomous release path. The staging launcher must stay at one
task until the two-seeker synthetic drill passes. Never use an employee test
account, a fake applicant, or a synthetic job to send a real employer form.

## Deployment gate

**Current block:** The previously documented `greenhouse` cloud task used a
browser-derived final POST and receipt. That route is now rejected at the
Fargate launcher, task CLI, and direct legacy runtime entry point. Do not set
`EnableReviewedGreenhouseRuns=true` or issue a permit expecting it to submit.
The switch may be reconsidered only after the separate trusted owner capture,
one-send sender, first-party employer receipt attestation, and network/time
confinement are wired and independently validated on an exact run. A permit by
itself is not that proof.

The browser-to-sender handoff now has two isolated library pieces:
`createTrustedGreenhouseSubmitBridge` aborts one exact intercepted POST in
Chromium before passing its bytes onward, and `sendInterceptedGreenhousePost`
IAM-signs one call to the private sender API. These modules are **not wired to
the cloud task CLI or launcher**. A real Chromium fixture test confirms that
the browser's final POST is aborted before it reaches the simulated employer,
with one sender handoff across two clicks. This does not prove that a real
employer page reaches the reviewed action, that the separate owner service can
issue its signed form materials, or that the task network blocks direct
employer writes. Keep the deployment switch false until those boundaries and
the exact-run one-send receipt are validated together.

Staging preparation on 2026-11-29: CloudFormation stack
`openapply-staging-reviewed-greenhouse` registered task definition
`openapply-staging-reviewed-greenhouse:2` from source commit `00c572a` and
immutable ECR digest `sha256:8c51cce14ad2c30db3e62d8e4c660ec2fb2c7e823c436f6209ff3f39f91b14fd`. Its
container default is `OPENAPPLY_SUBMISSION_MODE=disabled`. The task role has
one inline policy allowing `lambda:InvokeFunction` on the staging artifact
broker and no attached policies; the ECS cluster has zero running tasks. The
launcher and broker still have empty reviewed-task and operator parameters,
the launcher real-submission switch is `false`, and the preview task remains
selected with a one-task ceiling. This registration starts no application.

1. Integrate and review the hosted submission PR stack, including the exact
   Greenhouse adapter, encrypted handoff, queue crash fences, and permit gate.
   All CI checks must pass on the combined SHA. Build the browser image from
   that SHA and pin it by ECR digest.
2. Deploy `deploy/aws/reviewed-greenhouse-task-staging.yaml` with an immutable
   image digest. The task definition defaults to `OPENAPPLY_SUBMISSION_MODE=disabled`
   and its task role may invoke only the exact-run broker. Verify the task and
   execution role ARNs and that no direct DynamoDB, SQS, S3, or KMS grant exists.
3. Configure the launcher and broker with the exact reviewed task revision and
   the same explicit AWS reviewer principal ARN. Keep the launcher capacity at
   one. The launcher switch remains `false` until the synthetic backlog and
   crash drill passes and the job seeker has given exact-job consent.
4. Keep `EnableReviewedGreenhouseRuns=false` until a reviewed replacement
   launcher and task path uses the trusted sender and first-party receipt
   attestation. Then perform the single consented validation under its own
   explicit activation procedure.

## Permit and observation

The reviewer must use AWS credentials whose STS caller ARN is in both stacks'
`ReviewedOperatorIds` parameter. The permit CLI reads the current AWS account,
deployed stack wiring, immutable task definition, paid entitlement, queued run,
current consent, exact verified Greenhouse URL, and absence of a submission
intent. The final write is a conditional DynamoDB transaction that also fences
the reviewed lead URL and verification version. The launcher and broker compare
the live lead URL with the permit before using it. It has no
candidate-facing endpoint and writes no browser state or payment data.

Create a private, owner-only JSON file with `candidateId`, `runId`,
`reviewedPostingUrl`, `reviewedConsentVersion`, and `reviewedTaskArn`. Keep it
outside the repository with mode `0600`. Run
`npx tsx src/cloud/issue-real-submission-permit-cli.ts --input-file /absolute/private/review.json`
first without `--commit`; then rerun with `--commit`. The CLI prints no IDs or
candidate data. The permit expires after ten minutes. An operator can reissue
it only after another exact-job review while the dispatch is still queued and
no task or submission intent exists for the run. Keep the private file and
candidate material out of chat, logs, and PR descriptions, then delete it when
the review is complete.

## Reviewed form action before Submit intent

The browser task cannot write its own `REVIEWED_FORM_ACTION` authorization. The
operator uses the same configured AWS principal as the permit reviewer. After
the browser has reached the exact Greenhouse form but before it reserves a
`submit_intent`, inspect the job seeker's consent, job posting, and
the form action that would send the application. Record only the literal HTTPS
POST URL for the reviewed classic Greenhouse job, with no query or fragment.
Do not infer it from a different employer page or a redirected destination.

Create a separate owner-only JSON file outside the repository with
`candidateId`, `runId`, `leaseToken`, `reviewedPostUrl`, and `reviewedTaskArn`.
Use mode `0600`. Run
`npx tsx src/cloud/review-form-action-cli.ts --input-file /absolute/private/action.json`
for a read-only preflight, then rerun with `--commit` only after the operator
review. The CLI checks the AWS caller, enabled staging stacks, pinned ECS
revision, exact job and official lead fingerprint, launched dispatch, live lease, consent,
permit, and absence of any exact-job intent. Its create-only DynamoDB transaction checks those
rows again and records a row that expires in at most five minutes, further
bounded by the lease and permit. A retry cannot overwrite an existing row.
The CLI does not contact the employer or change the launcher switch. Delete
the private input file after the review; keep candidate details out of logs.

If the review window expires or any row changes, stop the run and repeat the
pre-submit review with a new run. If a Submit intent has since appeared, never
issue another action or a second submit click. The trusted
sender must still claim the one-send fence transactionally before any request.

Observe the ECS task, exact run journal, and verified employer confirmation.
If the browser pauses before Submit, let the job seeker review and create a
new run from updated facts. If the task crashes after a submission intent,
mark it for reconciliation and **do not click Submit again**. An exact-job
employer receipt is required before counting success. A DOM message alone is
not sufficient release evidence.

After the single run, return `EnableReviewedGreenhouseRuns=false`, retain the
evidence in the private review record, and reconcile any unresolved task or
journal state. Production autonomy still needs provider-specific real-site
evidence, a monitored beta, abuse and cost limits, and independent human
security review.

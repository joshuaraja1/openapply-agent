# Deploy staging voice controls

Use an authenticated Wrangler session for the OpenApply Cloudflare account. Run
`npx wrangler@4.169.1 whoami` to verify the account. If the session expires,
run `npx wrangler@4.169.1 login` and approve the browser prompt.

1. Build the run-creator and Fargate launcher packages with
   `npm run build:run-creator-lambda` and `npm run build:fargate-launcher-lambda`.
   Package each bundle at its ZIP root and upload it under a SHA-256 keyed S3
   object. Record the source commit and both artifact hashes.
2. Review the AWS change sets. For the legacy staging billing stack, fetch its
   original template and run `node scripts/staging-dispatch-template.mjs LIVE_TEMPLATE deploy/aws/hosted-billing-api.yaml`
   to prepare an additive template. Preserve the current billing parameters.
   Pass the run-creator artifact key, existing private bucket and run ledger,
   plus `EnableApplicationRunCreation=true` and `EnableDispatchControl=true`.
   The launcher change set uses its existing template and replaces only its
   `CodeKey`. Keep real employer submission disabled during the drill.
3. Build the app with the staging Cognito public outputs and existing feature
   flags. Set `OPENAPPLY_STAGING_VOICE_ENABLED=true` for the voice panel.
   Run `npm run staging:login:build`, then upload a version using
   `npx wrangler@4.169.1 versions upload --config cloud/staging-login/wrangler.jsonc --keep-vars`
   with the reviewed AWS origin and dispatch and voice feature flags.
   Verify the preview and promote the exact version with `versions deploy`.
4. With a disposable account, verify signed-in audio commands and keyboard
   controls. Voice accepts short recordings and maps a finite set of commands.
   Audio and transcript are not persisted by the application. Use the same
   account to check revision conflicts and reject an old resume after a newer
   pause. Delete the disposable identity and dispatch-control record afterward.
5. Prove Fargate task replacement against shared cloud state. Record distinct
   ECS task ARNs for A before and after replacement, show a separate account's
   application B progresses while A waits, and verify A's replacement reads
   the checkpoint and produces one exact fictional receipt. A child-process
   restart inside one ECS task does not satisfy this check.

The staging templates and endpoint are scoped to staging resources. Production
requires environment-specific identifiers, rate limits for transcription,
a reproducible cloud restart drill, and a recorded rollback version for each
cloud component before promotion.

## Staging verification on 2026-11-30

Worker version `a401d614-71f7-4fc3-a77e-0b764edf44e9` serves the staging
domain. The additive billing change set added only the dispatch-control
route, Lambda integration, permissions, and role. The launcher updated only
its Lambda package and returned an empty queue on its scheduled-event probe.

Disposable Cognito accounts successfully used MP4 and WebM recordings to
pause and resume through the live transcription and authenticated dispatch
routes. Each test removed its control record and disposable Cognito identity.
These tests exercised real cloud transcription and DynamoDB writes. They
did not enqueue an application or replace an ECS task. The microphone UI and
the two-task restart drill still need end-to-end verification.


## Two-task fictional fixture

The `fictional-replacement` browser task mode runs one application in two
sequential tasks. Give both tasks a disposable shared directory mounted at the
same absolute path through `OPENAPPLY_FIXTURE_SHARED_DIR`. Use a fresh directory
for every drill. The shared files contain only a fictional PDF and SQLite
journal. The journal uses rollback mode, and only one task should access it at
a time.

Set `OPENAPPLY_CLOUD_ACCEPTANCE_ONLY=1` and
`OPENAPPLY_SUBMISSION_MODE=disabled` on both tasks. Start with
`OPENAPPLY_FIXTURE_PHASE=park`. Wait for exit 0 and the `WAITING_HUMAN` record.
Start a distinct task with `OPENAPPLY_FIXTURE_PHASE=resume` and the same mount.
Require exit 0, a `SUBMITTED` record, one receipt, and one simulated submission
request. Record both ECS task IDs before removing the fixture directory.

The simulated employer runs on loopback inside each task. The replacement
recreates the fixture employer draft and matches the saved PDF hash before
completing the simulated intervention. This verifies workflow checkpoint
transfer and does not exercise the hosted broker, browser cookie import, or
the public employer submission path.


Provision a dedicated storage stack using
`deploy/aws/fictional-replacement-storage-staging.yaml` and the existing staging
private subnet and VPC. The runner expects it to be named
`openapply-staging-fictional-replacement-storage`. Build the reviewed source
into the staging ECR repository under the full source SHA. Run
`bash scripts/aws-fictional-replacement-drill.sh <full-source-sha>`. The
runner resolves the digest, registers a dedicated task definition, and starts
a replacement only after the first task has stopped and logged a parked
checkpoint. Use a fresh storage stack for another run.

On 2026-11-30, CodeBuild
`openapply-staging-fictional-replacement-image:bb35a332-571b-46cf-b36e-45fbd2db4c75`
built PR #482 source `7ec8fb209facc3e862578e6324cf58f74c1e4b9c`.
Both Fargate tasks used image digest
`sha256:4764d1b163fdd4c37b72d8c82f65583af3660809914f2012455f7d35dc0dcfed`.
Park task `8f5c6d03933642eab8fae4b0923c3c8c` logged `WAITING_HUMAN`.
Replacement task `950c1fff59a74cbaa00809b91d1680a5` reopened the same EFS
journal, logged `SUBMITTED`, and reported one simulated submission request
and receipt `FIX-97e3a06131ee`. Both tasks exited 0. This was the isolated
fixture task definition. The hosted application worker and dashboard were
outside this deployment.

A second staging run built source `8525420` with CodeBuild
`531d115a-e56c-4379-980a-85f397c9df85` and used a fresh EFS access point.
Task `fbf168c1f59e4fa580fbd0c0bc91e8cc` saved the fictional Chromium
session marker and parked. Task `7779d67b20cb4b979cf83674227a152d`
restored the marker in a fresh Chromium process and logged one simulated
submission with receipt `FIX-97e3a06131ee`. Both tasks exited 0. The marker
is test data, and the simulated employer is local to each task. This does
not exercise the real employer session or unsaved form edits.

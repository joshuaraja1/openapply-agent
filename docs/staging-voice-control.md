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

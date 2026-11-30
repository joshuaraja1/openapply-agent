# Pre-intent crash recovery

The owner-material task is one-use per run. A stopped `OWNER_TASK#run` row remains
as a tombstone, so a restarted browser worker cannot simply reuse the old
`REVIEWED_FORM_ACTION` or launch the owner again with a successor lease.

`createPreIntentCrashRecovery` creates a **new** run only after the job seeker
acknowledges another attempt for the exact job. It revalidates the live official
lead, paid access, and the same approved profile. The DynamoDB transaction
marks the old dispatch `blocked` with a recovery pointer and creates the new
RUN and fresh consent rows together. It requires the old browser task stopped,
the old owner task stopped or absent, no active lease or browser task, no exact
JOB intent, no deletion, and unchanged old run, profile, consent, and lead.
The new RUN records `recoveredFromRunId`; the old run cannot enter the queue
again. A failed or ambiguous transaction is safe to retry with the same new
run ID; a competing recovery ID is rejected.

Old browser state, provider inputs, PDF, reviewed action, and permit are never
copied. Any old encrypted material remains in the old run for its existing
deletion process. The new run needs its own permit, reviewed form action,
material capture, and Submit intent.

The signed-in `POST /api/applications/preintent-recovery` endpoint now calls
this transaction through the existing run-creator Lambda. It requires the
same-origin Cognito identity, the old and new run IDs, and the literal
acknowledgement `Retry this exact job with my approved profile`. API Gateway
and the Cloudflare front door route the call only when their separate
`EnablePreIntentRecovery` and `APPLICATION_PREINTENT_RECOVERY_ENABLED`
switches are enabled; both default off. The Lambda also checks its own switch,
so a direct API Gateway request cannot bypass the server-side gate. The endpoint
returns the new run ID, which still needs the ordinary enqueue action.

This endpoint applies to an unexpected **pre-intent crash**, not a deliberate
`needs_human` pause. A human pause follows the separate signed-in
`/api/applications/reviewed-retry` path, which also creates a new run and never
reuses a stale browser task. A cross-process fixture now parks A, completes B,
then invokes that route from a fresh process after A's task exits. It verifies
that the old lease cannot create a Submit intent, the old run cannot click, and
the two fictional exact-job receipts each appear once. The fake DynamoDB/S3
ports persist in a local JSON fixture file; this is a protocol test, not AWS.
Neither path restores an in-memory Chromium page after its Fargate task exits;
it rebuilds the exact application from persisted, approved inputs. The A/B
test and HTTP routing tests are fictional. A hosted list/action for crashed
runs, an actual Fargate task kill/replacement drill using shared AWS state,
and a real employer receipt remain unverified. Real submission stays disabled.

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
material capture, and Submit intent. This code is not connected to a hosted
recovery endpoint or staging task, and the A/B test is fictional. It does not
prove an AWS worker restart or real employer submission.

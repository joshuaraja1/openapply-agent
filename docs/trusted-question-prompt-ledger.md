# Trusted exact-question prompt ledger

`DynamoQuestionPromptStore` is an unwired, create-only contract for
`QUESTION_PROMPT#<run>#<prompt>`. It exposes no HTTP route, grants no browser-task
ledger permission, and does not enable an employer submission.

A separately trusted browser owner must independently acquire the complete
#334 Greenhouse question snapshot, then sign the capture with an Ed25519 key
unavailable to browser tasks. `canonicalQuestionPromptPayload` exports the
exact v1 signing bytes; `questionSnapshotDigest` exports the canonical snapshot
digest. The signature binds the job seeker and subject, exact run and job,
original owner lease token, consent version, embed and POST URLs, full form
snapshot, selected question, capture time, seven-day maximum expiry, and
reviewer identity. Hidden field names are signed; hidden values are never
captured. The bounded canonical signed payload and signature are saved with the
prompt row. Every read verifies the signature and all projected row fields;
`attestedBy` alone is never accepted as proof because other staging roles can
write generic ledger items. The writer recomputes the #334 form and question fingerprints and
rejects changed or duplicate fields.

Prompt creation happens **before submit intent**, while the cloud task owns a
live lease and the dispatch is launched. The writer consistently reads the
exact run, task, operator permit, official lead, and current paid entitlement.
A single DynamoDB transaction fences those rows, consent, deletion, the live
lease, the absence of submit intent, and the entitlement row and reconciler
revision before a create-only prompt Put. A changed or duplicate prompt cannot
replace an earlier capture.

The owner then saves the encrypted handoff checkpoint and marks the dispatch
`needs_human`. The job seeker can review the immutable prompt after the task's
lease and short operator permit expire. The reader requires the exact terminal
handoff, its original lease token, current run and consent, no deletion or
submit intent, and no reviewed retry already linked to that handoff. It does
not require a live browser lease. Answer storage rechecks the same terminal
handoff, current paid entitlement and revision, consent, deletion, exact prompt,
and absence of submit intent in one transaction. An approval remains attached
to the original run; it is not silently rebound to a retry run. A later retry
must obtain fresh employer lead, permit, form action, and one-send claim.

Remaining work: deploy an isolated trusted browser owner, protect and rotate
its signing key, grant narrowly scoped prompt Put rights, wire a signed-in
question UI and answer reader, and run a consented end-to-end handoff/retry
exercise. The new-run manifest issuer must verify an immutable two-way link to
the original `needs_human` run before using an old-run approval. No current
browser container should receive the signing key or `QUESTION_PROMPT` Put.

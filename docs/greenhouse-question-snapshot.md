# Greenhouse question snapshot boundary

`snapshotGreenhouseQuestions` reads one live Greenhouse embed after the caller
has verified the official board and requisition. It requires the exact frame
URL and exact-job classic Greenhouse POST action, bounds fields and labels,
rejects ambiguous or duplicate controls, and hashes question structure with
exact field names/IDs, input types, select/file multiplicity, file accept, and
both group and control labels. It rechecks the frame URL after reading the DOM.
The returned snapshot includes sorted hidden field names so a trusted owner
can recompute `greenhouseFormFingerprint` from the complete returned data. It
does not read applicant text values or hidden token values. A changed question, option,
field identity, or form action invalidates the fingerprint.

This is **read-only browser output**, not a trusted approval. The browser task
can be compromised or the employer form can change after capture. Do not write
`QUESTION_PROMPT` ledger rows or accept a job seeker's answer from this result
alone. A separately privileged owner must observe the same form, bind the
snapshot to the exact run/job/form action and current consent/lease, and create
the prompt row transactionally. The signed-in approval API from PR #329 must
then read that row and recheck it before a final manifest is issued.

Snapshot labels and choices may still be personal data supplied by an employer
form. Treat the result as private, bounded evidence. Never log or send it to an
analytics service. This slice does not connect to the hosted handoff, create a
trusted owner, deploy a route, or enable application submission.

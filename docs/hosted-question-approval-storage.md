# Encrypted exact-question answer storage

`DynamoQuestionApprovalStore` is an **unwired** implementation of the
create/revoke storage ports introduced by PR #329. It has no deployed route,
does not create a trusted question prompt, and cannot authorize an employer
submission or form manifest.

On create, the store copies the answer, checks its SHA-256 against the
job-seeker-reviewed record, and puts it in a create-only encrypted
`CandidateVault` object under `candidates/{id}/question-approvals/{artifactId}`.
This prefix is outside the browser artifact broker's S3 grant. The KMS
encryption context and authenticated data include `purpose=question-approval`;
the browser session policy denies contexts carrying that field. Only trusted
writers and future trusted readers should receive access to this prefix.
A durable, run-scoped pending attempt is written before encryption so an
ambiguous object or transaction result has a recoverable artifact ID. A DynamoDB
transaction then checks the candidate's deletion marker, exact run/job and
consent version, terminal `needs_human` handoff, absence of submit intent,
the current paid entitlement row and reconciler revision, and the trusted
prompt's candidate/run/job, original capture lease token, form and question
fingerprints, state, and expiry. It writes
only the artifact pointer, digest, and scope to the ledger. A losing concurrent
create purges its own artifact. It reports an identical active retry only when
DynamoDB says all preceding authorization checks passed and the final create-only
Put alone collided. Revoked consent or paid access, a changed run, a linked retry, an expired
prompt, or deletion fails closed even if an old matching row exists. A different or revoked
row is a conflict. The expiry check uses a fresh trusted clock after S3/KMS
encryption, so a prompt that expires during object creation cannot commit. The
response path never logs or returns the answer.

Revoke atomically creates a tombstone even if the approval Put has not committed
yet, so a later in-flight create cannot resurrect a revoked answer. For an
existing approval, it purges all encrypted artifact versions. If purge fails,
a retry reattempts it. The candidate deletion pipeline also
purges the full candidate object prefix, including `question-approvals/`.
The writer must have scoped S3/KMS access;
browser tasks must not receive ledger write or answer-read permissions.

Before production wiring, a separately trusted browser owner must create
question prompt rows. A signed-in UI must show the exact question and answer,
and the API must bind its token to the same job seeker. A future manifest writer
must re-read the encrypted answer under current consent and transactionally
fence the approval version in the one-send claim. A failed or ambiguous
transaction after object creation can leave an encrypted orphan. The store has
an idempotent reconciliation method that preserves a committed artifact and
purges a proven orphan after the attempt deadline. A trusted attempt enumerator,
repeated scheduler, IAM review, and AWS crash/deletion drill are still required.
The current class deliberately exposes no answer-read method.

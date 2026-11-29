# Hosted exact-question approval contract

The signed-in `/api/applications/question-approvals` handler has a separate,
disabled-by-default staging Lambda and a disabled-by-default Cloudflare route.
It cannot enable employer submission. GET with `runId` lists opaque prompt IDs;
GET with `runId` and `promptId` returns one signed, current question and its
bounded control metadata (field name, kind, label, required flag, and choices).
It does not return hidden form values or the full form snapshot. POST
accepts one answer for one run and question, with `this-run-only` scope. The
response does not include the answer. DELETE is supported by the handler and
store but is not exposed by the staging front door in this phase.

An implementation of `QuestionApprovalPorts` must load a trusted browser-owner
question capture, not a prompt written by the browser client. The capture must
bind the run, job, form fingerprint, question fingerprint, question text,
consent version, original capture lease token, expiry, and job seeker's
subject. Approval is allowed after the browser lease expires only while the
original dispatch is in durable `needs_human` state and has no linked retry. The API derives candidate
identity from a verified OIDC subject and refuses mismatches, expired prompts,
or revoked consent.

The approval store encrypts the answer separately from the DynamoDB
metadata, creates the exact run/prompt record atomically, makes retries
idempotent only for identical identity, scope, consent version, and answer
digest, reports a different existing approval as a conflict, and tombstones
revocations. The handler caps streamed request bodies before buffering; a
missing Content-Length does not bypass the limit. A later
manifest writer must reload the encrypted answer and transactionally fence
the approval version and consent before the one-send claim. The independent
capture signer and manifest connection are **not implemented here**.

The staging deployment requires `EnableQuestionApproval=true`, a packaged
`QuestionApprovalCodeKey`, the exact `QuestionReviewerArn` and its Ed25519
`QuestionReviewerPublicKeyPemBase64`, and the Cloudflare
`QUESTION_APPROVAL_ENABLED=true` flag. Keep both flags off until the trusted
capture signer is provisioned and its public key is configured. The dedicated
Lambda role cannot call employer sites or read Stripe secrets. It reads only
the current signed prompt and paid access, and writes encrypted answer
artifacts under `question-approvals/`.

Job seeker review is self-attestation, not third-party validation of years of
experience or work authorization. The agent must not infer legal,
demographic, or employment-history answers from a résumé or model output.

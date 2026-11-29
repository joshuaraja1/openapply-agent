# Hosted exact-question approval contract

The signed-in `/api/applications/question-approvals` handler is an **unwired
contract**. It is not registered with the deployed run-creator API and cannot
enable submission. It accepts one answer for one run and one captured employer
question, with `this-run-only` scope; DELETE requests revoke that exact record.
The response does not include the answer.

An implementation of `QuestionApprovalPorts` must load a trusted browser-owner
question capture, not a prompt written by the browser client. The capture must
bind the run, job, form fingerprint, question fingerprint, question text,
consent version, original capture lease token, expiry, and job seeker's
subject. Approval is allowed after the browser lease expires only while the
original dispatch is in durable `needs_human` state and has no linked retry. The API derives candidate
identity from a verified OIDC subject and refuses mismatches, expired prompts,
or revoked consent.

The approval store must encrypt the answer separately from the DynamoDB
metadata, create the exact run/prompt record atomically, make retries
idempotent only for identical identity, scope, consent version, and answer
digest, report a different existing approval as a conflict, and tombstone
revocations. The handler caps streamed request bodies before buffering; a
missing Content-Length does not bypass the limit. A later
manifest writer must reload the encrypted answer and transactionally fence
the approval version and consent before the one-send claim. These storage,
capture, and manifest connections are **not implemented here**.

Job seeker review is self-attestation, not third-party validation of years of
experience or work authorization. The agent must not infer legal,
demographic, or employment-history answers from a résumé or model output.

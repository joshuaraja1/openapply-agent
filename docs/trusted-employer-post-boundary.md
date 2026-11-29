# Trusted employer POST capture contract

`src/cloud/trusted-employer-post.ts` defines a **disabled, unwired** staging
contract for the one final Greenhouse POST. It does not grant any browser task
permission, deploy a sender, or enable real applications.

The intended sequence is:

1. The browser owner prepares the form. The queue journal reserves submit intent
   and an exact receipt artifact ID before any final click.
2. A separate capture identity loads the run, reviewed posting and form action,
   current consent, entitlement, lease, and permit from trusted storage. It
   atomically claims the sole upstream send. Browser-provided job IDs and URLs
   are ignored except for exact equality with the trusted form action.
3. The browser's final request is intercepted. The capture identity alone sends
   the bounded form bytes to the exact HTTPS employer endpoint, with redirects
   and automatic retries disabled. An ambiguous timeout after the claim stays
   in reconciliation. It never causes a second POST.
4. A reviewed parser extracts explicit exact-job confirmation from the actual
   employer response. The capture identity creates the encrypted receipt at the
   journal's reserved, create-only object key; its attestation hashes those same
   plaintext bytes. It then invokes the trusted verifier from PR #313.

The browser can supply form data and session cookies. The capture contract now
requires an exact approved-form manifest comparison before the permanent send
claim. It rejects changed or extra answers, changed uploaded bytes and
unreviewed cookies. It rebuilds the outgoing URL-encoded or multipart body
from the approved semantic fields and verified file bytes, with a new multipart
boundary and only controlled headers. The browser's raw multipart bytes and
unrecognized part headers are never forwarded. A trusted manifest loader/writer
and transactional manifest fence are still required. See
`docs/approved-employer-form-boundary.md`. The provider response parser also
remains unimplemented.

`DynamoTrustedEmployerBinding` now defines a fail-closed staging read of the
capture authorization. It requires a current run, started reviewed task,
granted consent, owned lease, live permit, unchanged official lead, paid access,
reserved submit intent and a `REVIEWED_FORM_ACTION#<runId>` ledger row. That
row contains the exact classic Greenhouse POST URL, run/job/lead IDs, reviewed
lead fingerprint, owner token, consent version, task revision, reviewer ARN and
a short expiry. An operator-only, create-once staging writer can now create
this row after reviewing the actual form action. Browser tasks do not receive
ledger write access. The one-send claim transactionally rechecks these fields,
including `verifiedAtEpoch`; a reader preflight alone cannot prevent a race
with revocation or lead refresh.

The durable one-send claim condition-checks the exact selected paid billing
entitlement row and a subject revision advanced by every reconciler-paid
replacement. The reader rejects a missing or unstable revision. Free grants
cannot authorize real sending until a trusted grant writer joins the revision
protocol. See `docs/subject-entitlement-fence.md`. The capture contract remains
unwired.

The current Fargate task has outbound network access. Moving the approved POST
to another Lambda alone would not stop a compromised browser task from sending
an unaudited HTTPS POST directly. Production wiring requires enforced egress
isolation or a separate trusted browser owner; a browser-side Playwright route
is a safety control, not a security boundary. The durable claim and standalone
transport are implemented but not connected. The service must still implement
encrypted S3/KMS receipt creation, attestation creation, verifier invocation,
and controlled AWS crash tests. See issue #314.

The disabled NAT-free staging isolation slice and its required deployment
proof are in `docs/aws-reviewed-browser-isolation.md`. It cannot browse an
employer site until a trusted gateway/owner is built.

`trusted-greenhouse-transport.ts` now provides a **standalone, unwired**
one-request HTTPS transport. It rejects other hosts and malformed headers,
sets a 15-second abort signal, disables redirects, caps request and streamed
response bytes, and never retries. The capture contract still owns the durable
claim and treats every timeout or redirect as needing reconciliation. This
transport does not itself authorize a form, parse an employer confirmation,
or grant a browser task access to send. The exact provider response parser
requires a consented real-site fixture; a generic “thank you” page cannot be
turned into a verified exact-job receipt by assumption.

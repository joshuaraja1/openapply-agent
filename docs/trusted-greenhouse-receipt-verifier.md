# Trusted Greenhouse receipt reconciliation (staging)

The browser task may reserve a receipt slot and upload one encrypted object. It
must not confirm a real application. The trusted verifier Lambda uses its own
IAM role, reads the exact reserved S3 key, decrypts it with the candidate and
artifact KMS context, computes the plaintext SHA-256, checks the Greenhouse job
and URL, and requires a matching independent first-party attestation before it
transacts the journal state to `confirmed`.
The verifier caps the encrypted receipt envelope at 32 KiB before decryption;
the S3 reader enforces that cap against object metadata and while streaming.

The confirmation transaction requires the original trusted `RUN` row and the
one-run approved permit row, plus current consent and a verifier-owned lease.
It intentionally does **not** require the permit to remain unexpired or the
paid entitlement to remain active after the click: these authorize the final
click before it happens. A delayed, independently verified employer response
is still a factual result of that one authorized click. Revoked consent or a
deletion fence continues to block confirmation.

`deploy/aws/trusted-receipt-verifier.yaml` has no public endpoint or browser
task invoke grant. It creates the attestation table with **no writer grant by
default**. A dedicated capture-evidence role is defined behind
`EnableTrustedCaptureRole=false`; do not enable it until the sender, parser,
network boundary, and deletion fence have been reviewed and staged. The table
is therefore empty in the current deployment, and real confirmation fails
closed. The browser-authored JSON cannot prove an employer submission on its
own.

`AwsTrustedPostEvidence` implements the capture contract's receipt and
attestation ports but is **unwired**. It requires the durable one-send claim
before writing the reserved receipt through the envelope-encrypted vault. A
transaction also creates one `RECEIPT_WRITE#<runId>` row with a 960-second
hold, conditioned on the absent deletion fence and exact claimed send. The
scheduled deletion worker treats that row as an active writer. A deletion
that races the S3 write therefore waits until the bounded capture execution
has ended, then removes **all object versions** under the job seeker's S3
prefix before removing metadata. An absent or malformed expiry holds deletion
for repair. The capture role must retain a hard runtime of at most 900 seconds
and must never be granted to a long-lived container; this timing invariant
needs an AWS crash and delayed-S3 drill before enabling capture. It
then re-reads that exact object, compares its plaintext SHA-256, and atomically
condition-checks the claimed send, reserved submit intent, and deletion fence
while creating the independent attestation row. It invokes only the exact
verifier function. A crash after an S3 write or attestation write remains
`needs_reconciliation`; this adapter never retries the employer POST. The
capture contract reports `captured` only when the verifier invocation returns
the exact JSON string `"confirmed"`. A successful Lambda transport response
with an empty, malformed, or `"needs_reconciliation"` payload remains
`needs_reconciliation` and cannot authorize another send. The
durable write reservation closes the pre-write read/purge race but does not
make S3 and DynamoDB atomic. A crash after the write leaves evidence for
reconciliation; deletion eventually purges it after the hold. No failure
clears the one-send claim or retries the employer POST.

Before enabling this path for real applications:

1. Implement and review a first-party employer-response capture source that is
   outside the browser task's authority. It must bind a successful response,
   exact employer requisition, explicit application confirmation, run ID, and
   receipt digest. Give only that service create-only attestation write access.
2. Connect a post-click trigger or reconciliation queue to the verifier Lambda.
   Keep the task role unable to invoke it or write its table or journal rows.
3. Run controlled AWS S3/KMS/Dynamo integration tests, crash/redelivery drills,
   and a consented real-site application with an exact-job employer receipt.
   Obtain independent human security review before unattended production use.

Missing, tampered, unbound, or uncorroborated receipts remain
`needs_reconciliation`; no path here issues a second Submit click.

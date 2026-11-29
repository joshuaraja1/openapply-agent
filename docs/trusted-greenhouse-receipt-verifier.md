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
task invoke grant. It creates the attestation table with **no writer grant**.
The independently trusted capture/reconciliation writer is not implemented or
deployed. The table is therefore empty and real confirmation fails closed.
The browser-authored JSON cannot prove an employer submission on its own.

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

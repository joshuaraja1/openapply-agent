# Trusted sender composition: encrypted form read

`DynamoTrustedApprovedFormReader` adds the missing trusted read of a committed
`APPROVED_FORM_MANIFEST#<run>` row. It strongly reads the exact row, checks the
candidate, run, lease, lead, job, consent, receipt artifact, and destination,
then decrypts only that row's approved-form artifact with its recorded digest.
It rejects cookies, duplicate fields, unbacked provider tokens, stale provider
materials, and a changed row. Decrypted bytes are cleared before returning the
parsed manifest.

The synthetic composition test combines this reader with the existing
canonical-payload check, one-send claim contract, bounded Greenhouse transport,
and receipt writer contract. It uses a fake HTTP response and a fixture parser.
No new runtime entry point, IAM grant, AWS task, or real employer POST is
introduced. The staging real-submission switch stays off.

Before any real sender is wired, the one-send transaction must also condition
on the exact committed manifest and provider-material expiry, rather than
relying only on this preflight read. A separately reviewed exact-job employer
response parser needs a consented Greenhouse sandbox or named application
fixture. The trusted owner must be deployed with measured hard stopping and
network confinement, and the browser task must have no direct employer POST
route. A generic 2xx or browser thank-you remains insufficient confirmation.

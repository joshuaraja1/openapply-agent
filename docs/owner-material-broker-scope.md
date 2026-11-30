# Owner-material tenant-scope contract (unwired)

`authorizeOwnerMaterialOperation` is a pure policy check for the future
material data broker. It binds a broker-loaded task identity, candidate,
run, lease, and expiry to every operation. Profile reads require the exact
approved artifact ID; provider-input and verified-PDF reads/creates require
the exact run-local object key and purpose-bound KMS encryption context.

This module performs no AWS call and has no route, Lambda, task role, or
deployment. The broker must authenticate the IAM caller, strongly load the
current owner-task and run/lease/deletion records itself, and never accept a
binding supplied by the material task. It must execute only reviewed
high-level operations; it should not expose a generic DynamoDB, S3, or KMS
proxy. A create request needs create-only object semantics and ledger
reservation before ciphertext write. Conditional commit needs the existing
fact-backed manifest transaction and entitlement checks.

Tests exercise cross-candidate and cross-run keys, stale leases, task
identity, approved profile ID, provider/PDF prefixes, and KMS context
confusion. These are policy fixture tests; they do not demonstrate a working
broker, cloud IAM isolation, resumed job application, or employer submission.

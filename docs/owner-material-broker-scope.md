# Owner-material tenant-scope contract (unwired)

`authorizeOwnerMaterialOperation` is a pure policy check for the future
material data broker. It binds a broker-loaded task identity, candidate,
run, lease, and expiry to every operation. Profile reads require the exact
approved artifact ID; provider-input and verified-PDF reads/creates require
the exact run-local object key and purpose-bound KMS encryption context.

The policy performs no AWS call and has no deployed Lambda, task role, or
route. The broker must authenticate the IAM caller, strongly load the
current owner-task and run/lease/deletion records itself, and never accept a
binding supplied by the material task. It must execute only reviewed
high-level operations; it should not expose a generic DynamoDB, S3, or KMS
proxy. A create request needs create-only object semantics and ledger
reservation before ciphertext write. Conditional commit needs the existing
fact-backed manifest transaction and entitlement checks.

`handleOwnerMaterialBrokerOperation` supplies an **unwired private HTTP
boundary** with a fake-adapter integration test. It derives the task ARN from
API Gateway's AWS_IAM context and pinned role/cluster, checks the private VPC
endpoint, loads a durable binding through an injected port, applies the scope
policy, and calls a named-operation adapter. The fixture proves a valid
reservation reaches the adapter while a different IAM task, stale lease, or
unknown JSON operation does not. No Lambda handler or AWS adapter is attached;
the injected binding port must be replaced by a strongly consistent,
authenticated implementation before any deployment.

Tests exercise cross-candidate and cross-run keys, stale leases, task
identity, approved profile ID, provider/PDF prefixes, and KMS context
confusion. These are fixture tests; they do not demonstrate a deployed broker,
cloud IAM isolation, resumed job application, or employer submission.

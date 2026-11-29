# Private Greenhouse sender staging route

This change composes the existing exact-task binding, encrypted approved-form
reader, durable one-send claim, pinned HTTPS transport, narrow first-party
response parser, and encrypted receipt writer in a dedicated Lambda. The
browser task does not receive DynamoDB, S3, KMS, or verifier permissions from
this stack. The private API requires AWS_IAM and the reviewed execute-api VPC
endpoint. Its Lambda permission is scoped to the POST route.

The CloudFormation template defaults to no resources. Even when the route is
provisioned, `TRUSTED_POST_SEND_ENABLED` is fixed to `false` in this template,
so the handler returns 503 before constructing AWS clients. Enabling employer
sending requires a separate reviewed template change and deployment. There is
no live sender invocation in this PR.

The Lambda package is pinned to a specific S3 object version. Before any stack
creation with `EnableTrustedPostRoute=true`, run:

```sh
node scripts/aws-trusted-post-code-preflight.mjs BUCKET KEY OBJECT_VERSION REVIEWED_ZIP_SHA256
```

Pass the same bucket, key, object version, and digest as the stack parameters.
The preflight downloads that exact S3 version and rejects a mismatched digest;
the digest parameter alone does not validate the object. Record the code review
commit and artifact hash with the deployment evidence.

The synthetic test composes one approved manifest, one send claim, bounded
transport, exact-job parser, and receipt evidence. It proves duplicate
delivery cannot produce a second synthetic POST. It does not establish that a
real Greenhouse employer returns the parser's narrow confirmation shape.

The queue now recognizes a `trustedCapture` completion marker from a future
browser adapter. That marker contains no receipt bytes and is never itself
proof of submission. The queue acknowledges the run only after a fresh broker
read says the independently verified journal row is `confirmed` for the same
run, exact job, and receipt artifact reserved by its submit intent, with a
valid receipt digest. A missing or mismatched confirmation remains
`needs_reconciliation`; it never triggers another final click. The browser
adapter and its private sender call are still unwired and disabled.

The sender invokes the independent verifier while the browser task still
owns the journal lease. It passes that exact lease token through its private
Lambda invocation, and the verifier uses it only for the final DynamoDB
transaction that checks current ownership, expiry, consent, permit, run, and
reserved receipt. It does not release the browser's lease. After a crash,
operator reconciliation continues to acquire its own fresh lease. An expired
or mismatched token leaves the one-send claim and receipt uncertain; it cannot
cause a second employer POST.

Before enabling the route, verify the reviewed task role ARN and its exact
role name, task definition, cluster, private endpoint, isolated network,
dedicated NAT sender subnet, KMS key, artifact prefixes, and entitlement and
attestation tables. Capture a consented first-party Greenhouse response for
the exact posting, then run a restart and late-write drill with a wider
watchdog margin. Keep the browser task's public egress blocked.

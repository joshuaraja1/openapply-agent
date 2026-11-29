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

The synthetic test composes one approved manifest, one send claim, bounded
transport, exact-job parser, and receipt evidence. It proves duplicate
delivery cannot produce a second synthetic POST. It does not establish that a
real Greenhouse employer returns the parser's narrow confirmation shape.

Before enabling the route, verify the reviewed task role ARN and its exact
role name, task definition, cluster, private endpoint, isolated network,
dedicated NAT sender subnet, KMS key, artifact prefixes, and entitlement and
attestation tables. Capture a consented first-party Greenhouse response for
the exact posting, then run a restart and late-write drill with a wider
watchdog margin. Keep the browser task's public egress blocked.

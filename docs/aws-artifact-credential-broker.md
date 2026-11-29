# Candidate-scoped artifact credentials

Status: draft code and CloudFormation contract. The broker stack is **not
deployed**, and no Fargate browser task has this permission. Real submissions
remain disabled.

## Boundary

The Fargate task role receives permission to invoke only the artifact broker
Lambda. It must not have direct DynamoDB, SQS, S3, KMS, or STS permissions;
durable run operations use the broker's explicit method allowlist described in
`docs/aws-run-state-broker-staging.md`. A trusted task launcher
checks the durable run, retrieves a 256-bit signing key from Secrets Manager,
and mints a random, HMAC-authenticated capability for one candidate and run.
It passes that capability privately in the ECS task override; hosted browser
tasks do not receive from SQS. The signing key stays with the launcher and
broker, never in the task. The launcher and task override are implemented in
draft PR #257, but they and the broker are not deployed for candidates.

The worker obtains the journal lease before requesting credentials. On each
request, it sends the lease token with the capability. The broker verifies the
capability and strongly consistent run identity, per-run consent, live lease
owner/run/expiry, and that the job is not confirmed or uncertain. It checks
paid/free access, repeats the lease/terminal-state check, then assumes a
dedicated data role for 900 seconds. The inline STS policy permits Get only
for the exact approved profile object ID in that run's trusted ledger row.
The broker reads that ID twice across billing and lease checks and fails closed
if it changes. The job-specific résumé PDF is generated from the profile in
the private task directory; it is not a second stored input artifact. KMS
Decrypt is bound to that profile artifact ID and the candidate's OpenApply
encryption context. KMS GenerateDataKey remains candidate-scoped so the worker
can encrypt a new receipt or browser handoff. Only the broker can write either
envelope to S3. A terminal `needs_human` run releases its lease. A signed-in
seeker can create a reviewed retry with a newly approved profile. The trusted
new run stores its source run ID, and the old terminal dispatch atomically
stores the new retry run ID. The new task obtains a fresh lease and requests
a separate grant for the exact old handoff artifact ID and digest. The broker
checks both link directions, same subject/lead/job, the strongly consistent
old `needs_human` pointer, the exact reviewed Greenhouse task definition and
one-run real-submission permit, and the new lease and billing state before granting
Get and Decrypt for that one old handoff object. The task verifies its digest
then starts a fresh employer form; it does not replay old DOM edits or cookies.
The data role and its session policy intersect. The worker's STS grant has **no
S3 PutObject permission**. For a receipt, the worker encrypts evidence with
the scoped KMS grant, then directly invokes the broker with a bounded encrypted
envelope. The broker verifies the live lease, exact reserved submit-intent
receipt ID, consent, billing, and deletion fence before it performs one S3
`PutObject` with `If-None-Match: *` under the exact run receipt key. The broker
role is the sole receipt writer. The broker derives run scope from the signed
capability before reading AWS state, and the runtime requests credentials only
after lease acquisition.
A confirmed, uncertain, expired, or released lease cannot obtain another grant
or brokered receipt upload.

Before STS, the broker transactionally checks that no deletion tombstone exists,
that the same run owns an unexpired lease, and writes an immutable `GRANT#<uuid>`
ledger row under the candidate partition,
with `expiresAt` set 960 seconds after reservation. The 60-second margin covers
the Lambda/STS interval and clock skew beyond the 900-second STS lifetime.
Deletion must inspect these rows with strongly consistent reads and stay pending
until every row has expired. A transaction failure means no STS call. This
closes the race between checking consent and recording the outstanding grant.

The template `deploy/aws/artifact-credential-broker.yaml` creates the broker
role/function, data role, and a managed policy allowing invocation of that
function. Attach that policy to the eventual Fargate task role **without**
attaching S3 or KMS policies. The KMS key policy must delegate use to IAM roles
in this account. Package `dist-hosted/aws-artifact-credential-lambda.cjs`
with `npm run build:artifact-broker-lambda`; pass only the signing-secret ARN
to CloudFormation. Its `SecretString` is a base64-encoded random 32-byte key.

## Threat model

- A compromised candidate browser task can use its own 15-minute grant to read
  only the exact reviewed profile bound to its run. It can generate a KMS data
  key for that candidate, but can decrypt only that profile artifact ID.
  It cannot Put, list, or delete S3 objects using task or STS credentials. A
  brokered receipt upload can write only the exact artifact ID reserved by the
  durable submit intent and only once. A compromised task may still fabricate
  its **first** receipt if the application adapter or verifier is compromised;
  this design protects the stored receipt from later replacement, not the
  authenticity of the initial employer confirmation. Real-site receipt
  verification and an independent security review remain release gates.
- A stolen capability can be replayed only for its encoded candidate and run,
  before its 30-minute expiry and while consent, access, and that run's exact
  fenced lease remain active. A capability alone cannot renew or acquire a
  lease; a stolen capability plus the live lease token can obtain a grant
  until the lease ends or the job becomes terminal.
  Treat it as a secret in ECS overrides and task memory. A task must not expose
  its metadata endpoint or environment to an untrusted browser page.
- A compromised trusted launcher or broker can mint or grant access across
  tenants. They are the high-trust boundary and require separate review,
  narrow IAM, monitored deployments, and key rotation. No public endpoint
  invokes the broker.
- Consent or payment can change between the final durable read and STS issuance.
  The broker checks consent twice, but cannot make Dynamo and STS one atomic
  transaction. Stop the task before deletion; wait out or otherwise revoke
  outstanding credentials before declaring a full purge complete.

## Revocation and recovery

An expired capability, expired/released lease, terminal submission, or revoked
consent/payment prevents a new STS grant.
Previously issued credentials remain usable until their 15-minute expiry;
deletion must stop and confirm every active ECS task stopped, wait until all
`GRANT#` rows expire, then purge every S3 version. The current PR does not yet
have the candidate-wide ECS task stop/ack integration, so deployment and a
public deletion guarantee remain blocked. The task must never log
capabilities, STS credentials, artifact bytes, or candidate facts. A broker
failure or expired grant aborts the task and leaves the durable submit journal
to decide whether reconciliation is needed. The runtime requests a grant for
profile read and another for receipt encryption, then invokes the broker for
the create-only upload. A failed or duplicate upload leaves the submit intent
for reconciliation; redelivery never clicks Submit again. Confirmed receipt
readers must use `readConfirmedReceipt`, which compares decrypted evidence with
the durable SHA-256 digest before exposing it. The worker cannot read receipts.
Previously issued grants remain usable for up to 15 minutes after withdrawal,
so the route stays disabled until task-stop and deletion tests pass.

## Required staging proof

1. Deploy into a disposable staging stack and use IAM simulation to show the
   task role has no S3/KMS access, while the data role has only the intended
   bucket/key ceiling.
2. Mint two synthetic candidates and two runs for one candidate. Verify that
   one task's temporary credentials can Get only its run's approved profile,
   cannot Get another artifact in the same candidate or another run's profile,
   cannot Get a handoff or approved answer, cannot Put to **any** S3 key, and
   cannot unwrap another artifact's KMS data key even for the same candidate.
   Verify the broker role can Put only receipts and handoffs. These staging IAM
   negative tests remain required; unit policy assertions do not replace them.
3. Confirm the synthetic run and try to obtain a new grant with the old
   capability and lease token; it must fail. Repeat after lease expiry and
   after a stale owner token. Revoke consent and payment, then show renewal
   fails. Verify a delete tombstone racing with grant reservation permits
   exactly one outcome: either no grant, or a durable `GRANT#` row that keeps
   deletion pending through its expiry. Stop and confirm the task has stopped,
   then complete the versioned-artifact deletion drill in issue #243.
4. In the same synthetic run, attempt two brokered uploads to the reserved key:
   first succeeds, second gets S3 precondition failure. Wrong reserved ID,
   terminal state, old lease, and deletion tombstone fail before S3. A crash
   after the first upload but before confirmation must not cause a second
   Submit click. Tamper a stored receipt version in staging and verify the
   confirmed digest reader rejects it.
5. Rotate the signing secret, ensure new capabilities use the new key, and
   invalidate old capabilities within their 30-minute maximum lifetime.

AWS documents that [STS session policies intersect role permissions](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_sts-comparison.html)
and [KMS encryption context can constrain cryptographic permissions](https://docs.aws.amazon.com/kms/latest/developerguide/conditions-kms.html).

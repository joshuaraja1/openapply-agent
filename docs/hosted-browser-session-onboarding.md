# Hosted browser sessions and prior applications

## Current boundary

BrowserOS neo is the user's local, persistent browser. It can assist local
discovery and the legacy local queue, but its profile is not mounted in the AWS
Fargate task. Each hosted task starts a separate Playwright Chromium context.
The Cloudflare Worker handles web/API traffic; it does not run that Chromium
context or carry the user's existing site logins. Keeping Neo open on the
laptop is therefore not a prerequisite for a hosted task once the hosted
product has its own authorized session.

The hosted handoff checkpoint being reviewed in PR #400 is run-scoped browser
`storageState`, captured *inside* the hosted Chromium context after a pause.
It is not a Neo import, a durable account login service, a saved form draft,
or evidence of an earlier application. PR #402 adds a live DOM re-snapshot
primitive; it does not make old local sessions available in the cloud.

## First hosted sign-in, opt in per site

1. The signed-in job seeker selects **Connect site** for a supported employer
   or job source and sees the exact origin and what the agent will do there.
   This grants access only to that job seeker's isolated hosted browser. An
   application that requires an unsupported identity-provider redirect pauses
   instead of widening the origin automatically.
2. The service allocates one short-lived browser task bound to the job seeker,
   site, and nonce. The job seeker completes login and any MFA in an
   authenticated live browser handoff. The application never asks for a portal
   password in OpenApply's own form, and support staff never receive the live
   session or its credentials.
3. On explicit **Save session for this site**, the browser captures only the
   site's necessary storage state, validates its hosts and size, then stores
   the encrypted state in that job seeker's private vault. A successful login
   alone must not silently persist the session. The browser task closes after
   saving. Browser cache, downloads, history, password-manager data, and the
   whole user-data directory are not imported.
4. A later task reads that state only under a job seeker, site, run, and lease
   scoped grant. It reopens the exact official posting, checks its current
   identity and entitlement, and pauses for login again if the site rejects
   or expires the session. Each task uses a clean private directory and
   removes temporary plaintext on exit.
5. The account UI lists connected sites, last verified time, and **Disconnect**.
   Disconnect revokes future reads and deletes the encrypted state and any
   active browser task before reporting completion. Account deletion covers
   these objects too. Rotation, expiration, and logout must be tested for each
   supported provider.

This is a proposed product flow, not an enabled endpoint. It needs an
authenticated live browser connection, site-session vault wiring,
revocation and deletion wiring, and provider-specific login tests. Do not
reuse the run-scoped handoff object as an unbounded account-wide cookie jar.
Do not collect the entire Neo profile or copy its raw cookie database to the
cloud. A future local-to-cloud import would need its own consent, source
verification, credential boundary, and deletion review; it is not required
for the first hosted release.

The site-session vault primitive now has its own `site-sessions/` object prefix,
KMS encryption purpose, exact-host state validator, 128 KiB plaintext bound,
and version-purge operation. It is deliberately not exposed to browser-task
artifact grants. Deleting an S3 object alone is insufficient if a task has
already restored its plaintext state.

The separate staging site-session registry template and Dynamo adapter provide
conditional create/reconnect, a strongly consistent active read, a durable
revocation tombstone, and TTL only after an encrypted object's versions are
purged. The disconnect lifecycle orders tombstone, confirmed task stop, S3
version purge, then purge confirmation; an interrupted step leaves the
tombstone for retry. This remains a library contract until the authenticated
account endpoint and ECS task-stop adapter are connected and deployed. A browser
task must recheck the active registry revision immediately before using the
restored session. DynamoDB TTL is asynchronous and never grants or denies
access by itself.

The staging account page now includes a feature-flagged **Connected job sites**
panel and an unwired authenticated HTTP contract. It lists only safe metadata,
starts a connection through a same-origin handoff path, and requires a second
click to disconnect. An account-side adapter now composes the registry, intent
rows, vault purge, and task-stop port. A short-lived intent is scoped to one
job seeker, exact site, and one ECS task ARN. The authenticated `/save` request
records explicit consent only after that task has been bound; it cannot upload
cookies. A separate trusted save operation checks consent and task ownership,
validates exact-host browser state, encrypts it in the vault, then conditionally
activates the registry row. A definite conditional activation failure purges
orphan object versions. If the activation response is ambiguous, an exact
strongly consistent read decides whether to retain the object and intent for
reconciliation; it must not purge an object that an active row may reference.
The handoff UUID alone grants nothing.

The save contract now also requires a fresh Ed25519 capture proof. The account
service binds one public key and random nonce to the exact ECS task ARN in the
short-lived intent before consent; the isolated owner task signs the job seeker,
handoff, site host, task ARN, capture time, nonce, and browser-state digest.
The save service verifies that proof before any vault upload. A matching ARN
string alone is insufficient. A future launcher must generate a different key
per handoff, provision its private half only to that task, verify the ECS task
identity before binding, and destroy the private half when the task stops.
The verifier caps the parsed capture state before hashing and the vault has
its own plaintext bound. The private capture transport must also cap raw
request bytes before JSON parsing or cloning, so an oversized body cannot
consume unbounded memory upstream of the verifier.
Until that launcher and private capture transport exist, this remains a
disabled contract and not an operational site-login feature.

This code is not yet deployed or wired into the account Lambda. The live
`/site-connect/<id>` page, deployed private browser capture transport, and
owner-task signing-key provisioning do not exist, nor does a concrete ECS
stop-and-wait adapter for disconnect. The
disabled library path now indexes due `saving` and `aborting` intents and
has a bounded, durable-cursor reconciliation pass. It strongly re-reads an
exact intent and registry row, verifies a present encrypted object before
marking a committed session saved, or fences late activation before confirmed
owner stop and version purge. Ambiguous stop or purge leaves `aborting` for
retry. Cleanup starts only after handoff expiry plus 16 minutes, beyond AWS
Lambda's maximum 15-minute writer runtime with a one-minute margin. Activation
itself checks both the exact saving intent and the permanent
job seeker deletion marker in one DynamoDB transaction; final save marking
checks the marker and exact active site revision in its own transaction.
Neither write runs without the deletion ledger
table. The ordinary successful save also requires confirmed owner-task stop
before clearing its due index entry. Every handoff creation, task bind,
consent, and save reservation now atomically checks that the deletion marker
is absent; missing deletion-ledger configuration fails closed. The account
deletion library waits 16 minutes for an in-flight site save, confirms both
the sign-in launcher's global slot (including an unbound ambiguous RunTask)
and all bound sign-in tasks are stopped, purges the candidate vault prefix, and removes
site-session rows in bounded, retryable passes before marking deletion complete.
An active session read also checks the deletion marker. These deletion ports
are not yet wired into the deployed account Lambda. Recovery still needs a
scheduled Lambda and concrete exact-task stop adapter, plus a staging crash
and late-upload drill. Both the page and
Cloudflare proxy switches remain off until these gates and provider login
tests are complete. The panel must never be described as an active browser
connection while those gates are missing.

The private capture Invoke decoder is a library contract for a future
task-to-account Lambda call. Its event has exactly one base64url field containing
at most 128 KiB of UTF-8 JSON. It checks that encoded length before decoding,
then passes the parsed state to the one-time intent and Ed25519 proof checks;
the job seeker's public account API never accepts browser state. The future
sender must use an exact IAM-scoped Lambda Invoke grant, the receiver must not
log the invocation event, and the task's signing private key must be provisioned
only to the independently verified ECS owner task. The decoder does not provide
a live browser view, user input relay, sign-in page, or account endpoint. No
session can be connected merely by deploying this library.

Expired active sessions are discovered through a sparse lifecycle due index.
The bounded sweeper stores a versioned cursor per lifecycle state, advances it
conditionally before cleanup, strongly re-reads every hinted row, skips a
renewed revision, tombstones expired active rows, and retries revoked rows
whose cleanup stopped midway. A failed row cannot indefinitely starve later
job seekers; the cursor wraps at the end of the index. Its schedule and Lambda
are disabled by default in
staging. Activation requires a reviewed immutable Lambda ZIP and exact-version
digest preflight, a task-stop drill that reaches ECS `STOPPED` for both the
browser `TASK` and any dedicated `OWNER_TASK` from the guarded submit path,
S3 version-purge
proof, a confirmed alert path, and account-deletion integration. A failed
cleanup leaves a tombstone and causes the scheduled invocation to fail, so it
cannot silently claim complete deletion.

## Previously applied jobs

Cookies and cache do not reliably say whether a job application was submitted.
OpenApply's own exact-job ledger is authoritative for applications it submits.
For earlier applications, offer a separate, explicit **Import application
history** flow. Prefer a provider's official export/API where authorized, or
let the job seeker upload a history file or review mailbox receipts. Match each
record to employer, requisition ID, and submitted date, show uncertain matches
for confirmation, and mark source and confidence. A visited job page or
partially filled form is never treated as a submission. Imported records can
prevent duplicate applications, but must not be mislabeled as
OpenApply-confirmed employer receipts.

## Acceptance gates

- One job seeker can connect, use, and disconnect one supported site without
  touching another job seeker's browser state.
- Session save requires an explicit click and rejects foreign origins,
  oversized state, and a changed job seeker/site binding. No cookie value,
  token, or password appears in an API response, log, trace, or support UI.
- Expired login, MFA, CAPTCHA, and unsupported redirects pause for the job
  seeker. A resumed run checks the exact posting and durable submit intent
  before any final click.
- A crash, retry, deletion, or disconnect cannot revive a revoked session or
  submit twice. Storage TTL and retention are explicit and enforced.
- An imported previous application and an OpenApply employer-confirmed
  submission remain distinct ledger states, both covered by deletion rules.
- A consented real-site test and independent security review precede public
  autonomous submission.

# Trusted Greenhouse posting read contract

Status: **deployment disabled**. `src/cloud/trusted-greenhouse-read.ts` defines
the read-only binding, and `src/cloud/trusted-greenhouse-read-http.ts` adds an
AWS_IAM caller adapter. `deploy/aws/trusted-greenhouse-read-staging.yaml`
defines a private REST API and Lambda read route, disabled by default. Nothing
is deployed by this change, and the staging launcher remains on the preview
task. The separately reviewed POST stack is also disabled.

`src/cloud/signed-private-greenhouse-read-client.ts` is a narrow AWS SigV4
client for a **dedicated reviewed owner task**. It accepts only the
CloudFormation private base URL, endpoint ID, region, candidate ID, run ID,
lease token, a `posting` or `embed` selector, and GET/HEAD. It signs with
that task's AWS credentials. The lease token travels in the signed
`x-openapply-lease-token` header, never the URL query; the API rejects a query
token and duplicate or conflicting token headers. It accepts
only exact 200 HTML from the same URL, and caps the returned UTF-8 body at
512 KiB. It is not called by the current preview task or the disabled
`greenhouse` task mode. The disabled
`deploy/aws/reviewed-owner-read-task-staging.yaml` defines a separate ECS task
role and a read-only entry. It carries no provider signing key, broker, S3,
KMS, or ledger permission. The read stack attaches only the exact private
GET/HEAD API invoke policy to that role. Do not give the untrusted application
browser task the owner signing key or owner ledger permissions to use this
client.

The reviewed owner may request `GET` or `HEAD` for the official job posting
or its classic form embed by exact run and current lease. The embed URL is
derived from the reviewed posting's board and requisition, never from iframe
markup or caller input. It may not provide a destination URL, headers,
cookies, body, or response parser. The new adapter reads the caller's
AWS_IAM-authenticated assumed-role ARN and VPC endpoint ID from API Gateway's
request context, extracts the ECS task session ID, and matches it to the
strongly read `OWNER_TASK#<run>` record with purpose `provider-read`. It also
checks the separately started browser `TASK#<run>` and its permit; the two
task definitions and instances must differ. It rejects another role, task
instance, definition, endpoint, or run. Caller headers and ARN claims have no
identity authority. The private API permits only the owner task role,
source endpoint, and IAM-signed GET/HEAD methods. The current synthetic drill
token is not reused.

Before fetching, the trusted reader checks a live, exact run, launched
dispatch, started reviewed task instance, granted consent, unexpired lease,
one-run operator permit, unchanged official Greenhouse lead and posting URL,
absence of a submit intent, current paid entitlement, and the subject's
stable entitlement revision. It reads only the canonical
`https://boards.greenhouse.io/<board>/jobs/<post-id>` (or equivalent
`job-boards.greenhouse.io`) URL from the trusted lead, or the derived
`https://job-boards.greenhouse.io/embed/job_app?for=<board>&token=<post-id>`.
The transport uses one
15-second `GET` or `HEAD`, resolves only public IPv4 answers, pins the chosen
address while verifying the Greenhouse TLS hostname, and never follows a
redirect. It sends no cookies and only HTML Accept and identity-encoding
headers, requires an exact 200 URL and HTML response, and caps the body at
512 KiB. A mixed public/private DNS answer fails before a socket opens.
It rechecks the binding before releasing bytes so an observed revocation or
replacement during the fetch suppresses the response. It does not forward a
browser cookie or persist a response as a submission receipt.

The Lambda returns strict UTF-8 HTML text through the REST proxy integration;
invalid UTF-8 is denied instead of exposing a base64 payload. The private API
template provisions HTTPS through an `execute-api` VPC endpoint and one Lambda
in a NAT subnet. It applies a small stage request budget and exposes only the
official posting HTML. Its outbound security group allows HTTPS; the code
pins the exact Greenhouse host and path, rejects redirects, and never sends
employer POST. **Enabling this stack grants the reviewed owner task role
read-route access** through the API resource and endpoint policies and an
exact GET/HEAD `execute-api:Invoke` identity policy. The untrusted browser
role receives no read-route grant.

Before deployment, run the isolated-subnet synthetic drill and direct-socket
denial, verify the chosen NAT subnet's route and the private endpoint policy,
build the reviewed Lambda artifact, compare the exact S3 object version against
its reviewed ZIP SHA-256 with `scripts/aws-trusted-read-code-preflight.mjs`,
and inspect a change set. The template records that version and digest, while
the read-only preflight must be run and retained as deployment evidence. Keep
`EnableTrustedRead=false` until the role, endpoint, network, task definition,
and source artifact are ready together. Test
wrong task, role, endpoint, method, expired lease, consent revocation, paid
revocation, and a consented read-only Greenhouse posting and embed. A trusted launcher
still needs to write and reconcile `OWNER_TASK#<run>` conditionally, stop it
on deletion or revocation, pass the exact API and lease configuration, and
prove the separate task role and private endpoint in staging. The owner read
entry hashes and discards both HTML bodies; it is a connectivity probe, not form capture.
The existing owner capture can render only the reviewed posting and derived
embed through this signed client; it rejects all other assets, writes,
WebSockets, and redirects. The owner material service still lacks a deployed
task entry and exact private-read configuration, so no live form is captured
by this change. The capture browser disables page JavaScript and verifies that
the launched context actually enforces that setting: WebRTC ICE/STUN can send
UDP outside Playwright request routes. This limits capture to static classic
Greenhouse forms; a form requiring JavaScript fails closed rather than getting
an exception to the network boundary. Browser scripts, XHR, WebSockets,
arbitrary hosts, and employer POST remain denied. A separate claimed one-send
transport, fact-backed manifest, exact employer response fixture, and
independent receipt verifier are required before any real application
submission.

AWS documents [ECS task-role sessions](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/security-iam-roles.html),
[API Gateway private REST APIs](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-private-apis.html),
and the private `$context.identity.vpceId` and IAM
`$context.identity.userArn` [context fields](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-variables-for-access-logging.html).

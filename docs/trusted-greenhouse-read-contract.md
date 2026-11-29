# Trusted Greenhouse posting read contract

Status: **unwired**. `src/cloud/trusted-greenhouse-read.ts` defines the next
read-only boundary for the separate private gateway. It does not turn the
synthetic gateway into an employer proxy, deploy any task, or allow employer
POST. The staging launcher remains on the preview task.

The reviewed browser may request `GET` or `HEAD` for the official job posting
by exact run and current lease. It may not provide a destination URL, headers,
cookies, body, or response parser. A gateway adapter must authenticate the
calling ECS **task instance** independently of request JSON and pass its
candidate, run, task definition, and task ARN to this contract. The adapter
must also have a private listener that only the reviewed browser security
group can reach. The current synthetic drill token is not a production task
identity and must not be reused for this route.

Before fetching, the trusted reader checks a live, exact run, launched
dispatch, started reviewed task instance, granted consent, unexpired lease,
one-run operator permit, unchanged official Greenhouse lead and posting URL,
absence of a submit intent, current paid entitlement, and the subject's
stable entitlement revision. It reads only the canonical
`https://boards.greenhouse.io/<board>/jobs/<post-id>` (or equivalent
`job-boards.greenhouse.io`) URL from the trusted lead. The transport uses one
15-second `GET` or `HEAD`, disables redirects, sends only an HTML Accept header,
requires an exact 200 URL and HTML response, and caps the body at 512 KiB.
It rechecks the binding before releasing bytes so an observed revocation or
replacement during the fetch suppresses the response. It does not forward a
browser cookie or persist a response as a submission receipt.

Before deployment, implement and review the authenticated task adapter,
gateway IAM/secret distribution, request budget and rate limits, TLS to the
private listener, and an explicit resource policy for any additional site
assets. Browser scripts, XHR, WebSockets, arbitrary hosts, and any POST must
remain denied. Run the isolated-subnet synthetic drill and direct-socket
denial first, then a consented read-only Greenhouse posting validation. A
separate claimed one-send transport, fact-backed manifest, exact employer
response fixture, and independent receipt verifier are required before any
real application submission.

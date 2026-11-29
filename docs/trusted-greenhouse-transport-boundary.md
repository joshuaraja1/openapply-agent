# Trusted Greenhouse transport boundary

The unconnected owner sender has a single bounded HTTPS transport for a
reviewed Greenhouse form. It accepts only the exact HTTPS host and
`/employer/jobs/numeric-id/apply` path, with no query, credentials, port, or
fragment. It copies the approved form bytes before DNS resolution, rejects
private, reserved, mixed, and IPv6 answers, and pins a public IPv4 answer for
the connection while keeping the Greenhouse hostname for TLS certificate
verification and the HTTP Host header.

The native request sends once, has a 15-second deadline, never handles a
redirect, and captures at most 32 KiB of response. The caller owns and must
erase the returned response bytes after parsing. An error after the durable
one-send claim is ambiguous and must be reconciled; it must never trigger a
second employer POST.

This transport is not wired to a Lambda, ECS task, or public route. App-level
URL and DNS checks do not replace a reviewed AWS egress policy. Activation
requires a private sender route, controlled employer egress, a consented
first-party response fixture, an exact-job receipt parser, and an end-to-end
crash/redelivery drill. Tests inject the DNS result and transport; they never
contact an employer.

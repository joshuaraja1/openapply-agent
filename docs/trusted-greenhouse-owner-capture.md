# Disabled trusted Greenhouse owner capture

`captureTrustedGreenhouseOwner` is an unwired private browser-owner component.
It creates and destroys a unique private Chromium profile for each capture
with `launchBrowser({ serviceWorkers: "block" })`. Before navigation, it gates
the **whole browser context** to GET/HEAD for one exact posting and its exact
job embed, closes new WebSockets, and rejects popup pages. Responses stream
through a redirect-disabled, one-megabyte cap before reaching Chromium.
It will not submit an application.
No Fargate task, Lambda, public endpoint, or real-submission switch invokes it.

The owner reads the complete form snapshot and its hidden fields twice, then
signs their exact run, job, lead, lease, consent, form fingerprint, POST URL,
and ten-minute expiry with a dedicated Ed25519 key. The manifest issuer in
PR #373 accepts only a configured owner public key and checks the signed data
against current durable state. The signing key must live only in the eventual
private owner service, never in a browser task, public API, or job seeker data.

This stage intentionally rejects cookie or browser storage state, extra
frames, changed form actions, ambiguous field names, executable markup inside
the form, unsafe hidden values, and unapproved network attempts. It requires
an exact trusted PDF filename for the one supported upload control. The owner
does not attest any applicant-entered answers or PDF bytes; those need the
separate question approval and verified PDF paths.

Before deployment, wire this function to a dedicated owner process with a
fresh browser context, current trusted lead lookup, key management and
rotation, request authentication, no browser-task signer access, audit logging
without token values, crash-safe cleanup, and a controlled employer sandbox.
The runtime must have deny-by-default network egress at the container or VPC
boundary. Browser request routing does not cover every channel: WebRTC can use
UDP outside HTTP routing. A controlled deployment proof must show that WebRTC,
UDP, DNS, popups, and redirects cannot reach an unapproved destination before
this owner is enabled for any real employer page.
Real Greenhouse pages may require additional read-only assets or session
cookies; those cases currently fail closed and need a reviewed adapter.

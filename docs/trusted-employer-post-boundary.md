# Trusted employer POST capture contract

`src/cloud/trusted-employer-post.ts` defines a **disabled, unwired** staging
contract for the one final Greenhouse POST. It does not grant any browser task
permission, deploy a sender, or enable real applications.

The intended sequence is:

1. The browser owner prepares the form. The queue journal reserves submit intent
   and an exact receipt artifact ID before any final click.
2. A separate capture identity loads the run, reviewed posting and form action,
   current consent, entitlement, lease, and permit from trusted storage. It
   atomically claims the sole upstream send. Browser-provided job IDs and URLs
   are ignored except for exact equality with the trusted form action.
3. The browser's final request is intercepted. The capture identity alone sends
   the bounded form bytes to the exact HTTPS employer endpoint, with redirects
   and automatic retries disabled. An ambiguous timeout after the claim stays
   in reconciliation. It never causes a second POST.
4. A reviewed parser extracts explicit exact-job confirmation from the actual
   employer response. The capture identity creates the encrypted receipt at the
   journal's reserved, create-only object key; its attestation hashes those same
   plaintext bytes. It then invokes the trusted verifier from PR #313.

The browser can supply form data and session cookies, so the sender must compare
the request to the reviewed form and approved job seeker facts before sending.
It must cap form bytes, cookies, response bytes, and time, and avoid logging
these values. The current contract caps bytes and header shape but **does not
yet validate applicant fields or implement a provider response parser**.

The current Fargate task has outbound network access. Moving the approved POST
to another Lambda alone would not stop a compromised browser task from sending
an unaudited HTTPS POST directly. Production wiring requires enforced egress
isolation or a separate trusted browser owner; a browser-side Playwright route
is a safety control, not a security boundary. The service must also implement
durable claim storage, encrypted S3/KMS receipt creation, attestation creation,
verifier invocation, and controlled AWS crash tests. See issue #314.

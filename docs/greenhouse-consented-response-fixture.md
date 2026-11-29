# Greenhouse employer response fixture gate

This is the evidence gate for the **unwired** `parseExactConfirmation` port in
`src/cloud/trusted-employer-post.ts`. It does not authorize an application,
deploy a sender, or turn on the real-submission switch. A 2xx response or a
generic thank-you page is not an exact-job receipt.

## Why an observed fixture is required

[Greenhouse's Job Board API documentation](https://docs.greenhouse.io/job-board.html#submit-an-application)
documents an authenticated `boards-api.greenhouse.io` submission endpoint,
using a job-board API key held by the employer. It describes request fields and
validations but does not define a success response body or schema. OpenApply's
reviewed form action targets the distinct hosted `boards.greenhouse.io` or
`job-boards.greenhouse.io` origin. The API documentation cannot establish the
hosted form's response contract or prove that its body names the exact job.
Do not route job-seeker submissions through the API endpoint or treat its
published request rules as a hosted-form response specification.

## Capture a consented fixture

1. Select an employer-controlled test posting and account, or record explicit
   job-seeker consent for one named real posting. Record the board token,
   Greenhouse **job post ID** (the `id` from the [official job
   endpoint](https://docs.greenhouse.io/job-board.html#retrieve-a-job)), exact
   posting URL, company, role, consent version, run ID, and reviewer. Do not
   confuse `id` with `internal_job_id` or `requisition_id`.
2. Independently GET that official job endpoint immediately before the run and
   confirm the post is still live and matches the reviewed posting. Freeze the
   reviewed form action and approved answers in trusted storage. This gate also
   requires the existing one-send claim, entitlement, lease, and isolation
   checks from `docs/trusted-employer-post-boundary.md`.
3. With the real-submission switch enabled for **only this permit**, the trusted
   capture identity sends exactly one employer POST. Record the final request
   method, exact URL, SHA-256 of the bytes sent, UTC time, response status,
   response URL, allowlisted `content-type` and `location` headers, SHA-256 of
   the raw response body, and the bounded raw response body. Keep redirects
   disabled; record any 3xx as an uncertain outcome. Do not log cookies,
   authorization headers, multipart form bytes, or an unrestricted HAR.
   Playwright's [`Response.body()`](https://playwright.dev/docs/api/class-response#response-body)
   and network events can help inspect a manual browser run, but a browser
   authored capture is diagnostic only. The production receipt must come from
   the separate trusted sender that owns the actual upstream POST.
4. Store raw evidence encrypted with access limited to the capture and review
   identities; never commit the raw body, applicant data, cookies, or a HAR.
   A reviewer may create a **sanitized** fixture after checking that names,
   email addresses, phone numbers, free-text answers, and tokens are removed.
   Keep the raw body digest and redaction manifest so the reviewer can trace
   the sanitized fixture to the private original. A digest alone is not a
   parser fixture.
5. Independently corroborate acceptance for that exact job post through an
   employer-controlled test ATS record or another first-party employer
   acknowledgement tied to the same job post ID and submission. If the response
   lacks an explicit exact-job identifier, the parser must return `null` even
   when it says “thank you”; the run stays `needs_reconciliation`. Do not click
   Submit again to resolve uncertainty.

## Fixture manifest and parser review

The private fixture package should contain a manifest with these fields:

```json
{
  "schemaVersion": 1,
  "provider": "greenhouse",
  "boardToken": "<reviewed board token>",
  "jobPostId": "<exact official job post id>",
  "postingUrl": "<exact official posting URL>",
  "postUrl": "<exact reviewed form action URL>",
  "requestSha256": "<64 lowercase hex characters>",
  "responseStatus": 200,
  "responseUrl": "<actual response URL>",
  "responseContentType": "<actual content type>",
  "rawResponseSha256": "<64 lowercase hex characters>",
  "captureTimeUtc": "<ISO 8601 timestamp>",
  "employerAcceptanceReference": "<private exact-job corroboration reference>"
}
```

Use actual observed values; `200` above is only a manifest example, not an
expected status. The parser review must specify the exact response element
and job-binding rule found in the fixture. Test the accepted fixture alongside
altered job IDs, other board tokens, error pages, redirects, duplicate
confirmations, hidden or script-only text, generic thank-you pages, and
responses with no job identifier. All ambiguous cases must return `null`.
Wire the parser only after its fixture, independent acceptance evidence,
security review, and controlled staging crash/redelivery drill pass. Leave
the public autonomous-submission switch off until the monitored beta gate.

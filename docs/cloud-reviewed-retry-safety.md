# Cloud reviewed retry boundary

A paused browser form is not a durable form draft. The encrypted handoff stores
Playwright `storageState` (cookies and origin storage), which excludes unsent
input values, file selections, and changes to the live DOM. The staging preview
closes Chromium after each run. A job seeker editing the old browser page must
save the answer through the authenticated exact-question approval flow, or save
revised profile facts, before starting a reviewed retry. The old page's edits
must never be inferred from the handoff.

The version 1 checkpoint accepts only Playwright's cookie and local-storage
fields for the exact employer host. Cookies must be host-only and secure; a
leading-dot domain cookie or a non-secure cookie fails closed to fresh sign-in.
It rejects a cookie URL override, a foreign
partition key, extra or duplicate origins, and malformed or duplicated storage entries
before the encrypted checkpoint can be read back into a browser. This is a
restore boundary, not a saved form draft or an editing interface.
An employer session that depends on a cross-site partitioned cookie will pause
for a fresh sign-in rather than replaying that cookie under another site.

The retry creates a new run and a fresh browser context. It rechecks the exact
official job and re-snapshots the current form. Source-run answers can be reused
only when the new form, question, lead, consent, and retry pointers still match.
A changed required question stops manifest issuance and returns to the job
seeker. The durable submit intent keeps a crash or redelivery from making an
automatic second final click. These checks are exercised by the controlled
Greenhouse snapshot, manifest, handoff, and queue crash tests; they do not
demonstrate a real employer submission.

The browser-submit runtime remains disabled. Production pause/edit/resume still
needs a hosted, authenticated editing surface that writes approved facts and
question answers, followed by an end-to-end retry using the active trusted
owner submission path. Do not turn on autonomous submission based on this
synthetic regression alone.

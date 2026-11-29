# Approved final form payload boundary

Before a trusted capture service makes the permanent one-send claim,
`captureTrustedGreenhousePost` now requires an exact form manifest loaded from
trusted storage. The `matchesApprovedEmployerForm` comparator binds it to the
run, lease, job, lead, consent version and reviewed destination. It rejects
unexpected, duplicate or changed applicant fields; changed exact provider
tokens; mismatched file bytes, filenames or content types; and browser cookies
that were not explicitly supplied by a trusted owner. It caps the input before
parsing. A rejection creates no send claim and makes no employer request.

The manifest separates approved applicant answers from exact provider tokens.
A real loader must derive applicant values from the job seeker's reviewed
profile and exact approved screening answers; it must derive the resume hash
from the verified job-specific artifact. The browser must never create or
modify the manifest. Provider tokens and cookies are not applicant facts and
must come from a trusted browser owner or reviewed provider exchange.

This code is a fail-closed contract, **not an enabled real submission path**.
No trusted manifest loader or writer exists, and the one-send transaction does
not yet fence a manifest record/version against concurrent change. A production
sender must also eliminate multipart parser differences by reserializing only
validated fields and files, instead of forwarding browser raw bytes. That work,
the provider response parser, enforced browser egress isolation and consented
real-site validation remain prerequisites to enabling submissions.

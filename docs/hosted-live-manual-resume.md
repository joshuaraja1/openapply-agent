# Live browser edit re-snapshot

`resnapshotLiveManualEdits` is a narrow in-memory primitive for a browser
that stays open while a signed-in job seeker edits a form. It calls
`AgentBrowser.snapshot()` after the edit and returns fresh control references
and changed values. It does not fill fields, write facts, click Submit, or
approve any answer. The caller must bind the browser session to the current
job seeker and run, obtain their explicit approval of changed answers, and
repeat the final form action, consent, entitlement, and lease checks before
any submission.

The function stops if the exact page URL, title, visible text, question list,
or control order changes. It binds the HTML field name, resolved form action,
method, target, encoding, submit overrides, constraints, select option values,
and a hash of all form controls including hidden fields. A changed hidden
value or newly added field also stops the review. Older checkpoints without
this manifest are rejected. It also stops on duplicate controls or controls
whose checked/file state cannot be represented by the current browser
snapshot. These cases need a fresh human review, not an inferred resume.

The caller must arm `AgentBrowser.armReadOnlyFrameActions()` before the first
navigation and keep its network write fence active throughout manual editing.
The helper asserts that fence before and after re-snapshot and rejects if a
page script attempted a blocked write. This guard is needed because editing
an input can itself run JavaScript that sends a request. The form manifest is
still not proof of what arbitrary page JavaScript would submit; the final
submission path must revalidate the live form and exact employer receipt.

This is **not** a hosted edit session yet. The current cloud handoff closes
Chromium and saves browser storage state; storage state excludes unsent DOM
edits. The product still needs an authenticated, isolated live browser
connection or a separate approved answer capture, plus a durable encrypted
handoff and end-to-end pause/resume test. A newly started task must re-open
the exact job and re-read the form; it cannot restore unsent field values
from cookies alone.

`inspectReadOnlyHandoff` now performs that fresh re-open as a bounded
prerequisite. It validates the candidate, run, exact job, host, and age of a
lease-scoped handoff; requires a new empty browser profile; restores only
same-host cookies and local storage; and arms network write and cross-host
request fences before navigating. It returns a fresh snapshot and closes the
browser. The caller must have loaded the encrypted handoff under the active
run lease and keep the returned snapshot out of logs. This check does not
restore unsent form values, expose an editing connection to the job seeker,
approve answers, or permit a final click. It is not wired into the deployed
preview task yet. Same-host static GETs for scripts, styles, fonts, and images
are still permitted to render the form; the network fence cannot prove that
an employer does not attach a side effect to those GETs. Script fetch/XHR and
all writes stop the review.

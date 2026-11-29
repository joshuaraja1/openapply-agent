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
or control order changes. It also stops on duplicate controls or controls
whose checked/file state cannot be represented by the current browser
snapshot. These cases need a fresh human review, not an inferred resume.

This is **not** a hosted edit session yet. The current cloud handoff closes
Chromium and saves browser storage state; storage state excludes unsent DOM
edits. The product still needs an authenticated, isolated live browser
connection or a separate approved answer capture, plus a durable encrypted
handoff and end-to-end pause/resume test. A newly started task must re-open
the exact job and re-read the form; it cannot restore unsent field values
from cookies alone.

# AWS synthetic submit crash drills — 2026-11-29

Scope: isolated staging in account `205064803661`, `us-east-1`, using the
immutable synthetic browser image from the two-job-seeker drill. These fixtures
used `.invalid` pages only. The launcher real-submission switch stayed false.

## After durable intent

The synthetic task revision 7 used `OPENAPPLY_SYNTHETIC_CRASH_AT=after_intent`,
zero hold, and `OPENAPPLY_SUBMISSION_MODE=disabled`. The launcher was temporarily
linked to that exact revision at two slots after a passing preflight. Two
disposable job seekers queued three runs. The first two tasks exited with the
injected code 86. The third run advanced after a slot cleared; its first
attempt did not reach intent and it restarted once, then exited with code 86.
All three dispatches ended `needs_reconciliation`; each journal remained at
`submit_intent` with zero synthetic click attempts. Both slots cleared. The
fixture subjects were fenced and the preview task and one-slot ceiling were
restored with a passing preflight.

## After synthetic click

Revision 8 used `OPENAPPLY_SYNTHETIC_CRASH_AT=after_click` with the same safety
settings. The first two tasks exited with code 86. Their dispatches ended
`needs_reconciliation`; each exact synthetic journal recorded one click attempt
and no confirmation. The queued third run for the first job seeker launched
while that seeker's crashed run still owned an unexpired candidate lease. It
exited `lease_busy` before intent, then retried. This revealed an avoidable
launch and a gap between the active-task lock and lease expiry. The fixture was
fenced and the preview task and one-slot ceiling were restored. No tasks or
launcher slots remained active.

The launcher change in this PR checks the live candidate lease before selecting
a queued run and adds an atomic lease-expiry condition to both fresh and retry
task reservations. Focused tests cover an unexpired stopped-task lease. This
change was deployed as launcher source `baaa7038bb81f0dc497f0e645323e653b310406b`
while the preview task stayed at one slot. The preview preflight passed.

A fresh two-job-seeker, three-run fixture then retested revision 8 at two slots.
The first two tasks crashed after one synthetic click each. Their dispatches
became `needs_reconciliation`. While the first seeker's lease remained live,
its second run stayed `queued` with no task row; a launcher sweep returned
`capacity_busy`. After the lease expired, the launcher started that run at
generation 0. It also crashed after one synthetic click. All three dispatches
ended `needs_reconciliation`, all three journals remained at `submit_intent`,
and each recorded exactly one synthetic click attempt. Both slots cleared.
The fixture was fenced, the preview task and one-slot ceiling were restored,
and the preview preflight passed.

## Cleanup and remaining limits

The first after-intent and after-click fixtures were cleaned after temporary
artifact credential grants expired. The fresh after-click retest fixture remains
fenced until its grants expire; final cleanup and read-only deletion verification
must be appended here. Synthetic click records are **not** employer receipts.
This evidence does not validate a real employer application, provider behavior,
or the public release.

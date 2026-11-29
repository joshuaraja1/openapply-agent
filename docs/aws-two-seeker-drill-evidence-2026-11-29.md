# AWS two-job-seeker synthetic backlog drill — 2026-11-29

Scope: private staging account `205064803661`, `us-east-1`. This drill used two
disposable job seeker identities and three `.invalid` application fixtures. It
did not visit an employer, create a real receipt, or enable real submission.

## Reviewed deployment

- The broker and launcher Lambda stacks were updated from integration PR #300
  (`372f38fbdabafc794f6417148382202797e4c7ec`). The launcher retained
  `FARGATE_REAL_SUBMISSION_ENABLED=false`.
- The immutable synthetic image was
  `sha256:1f65bdc39eef067d753b6159800bf674bb4988bd906963db3af6c58709be6668`.
  The synthetic task definition was revision 6. Its environment selected
  synthetic mode and disabled real submission. IAM simulation allowed its task
  role to invoke the named artifact broker and denied direct DynamoDB, SQS,
  S3, and KMS operations.
- The launcher began on the preview task at capacity one. The preview preflight
  passed. It was switched to the exact synthetic revision at capacity one, then
  temporarily raised to two. The synthetic preflight passed at both settings.

## Observed behavior

1. The fixture CLI seeded two disposable subjects, encrypted profiles, three
   synthetic leads/runs, and short staging grants. It enqueued A1, A2, B1.
2. A one-slot sweep started A1. With capacity two, a sweep started B1 while A2
   remained queued. Both launcher slots were occupied by different subjects.
3. A1 was stopped before a submission-intent row existed. ECS reached STOPPED.
   The launcher sweep reconciled that stop and restarted A1 as generation 1.
   B1 continued without displacement.
4. B1 and retried A1 reached synthetic confirmation. Only after A1 released its
   subject lock did queued A2 launch. A2 also reached synthetic confirmation.
   All three dispatch rows ended `completed`. Their synthetic journal rows each
   recorded `syntheticClickAttempts=1`. Both launcher slots cleared.
5. Rollback fenced both disposable subjects, found no active synthetic tasks,
   restored the preview task and capacity one, and passed the preview preflight.

## Cleanup and limits

The first rollback attempt exposed a CLI parsing error for a missing DynamoDB
slot row. It was fixed and the restore completed. Fixture cleanup correctly
waited for short-lived artifact credential grants to expire before deleting
stored objects. The retry message was clarified. After grant expiry, cleanup
completed. A read-only check found only the deletion marker in each disposable
subject's ledger partition, zero object versions or delete markers in their
private artifact prefixes, no staging entitlement rows, and no fixture lead
rows. The launcher remained on the preview task at capacity one with no running
ECS tasks.

This establishes a bounded synthetic backlog and pre-intent restart in staging.
It does not establish employer-site reliability, post-intent/post-click crash
behavior in this deployment, an exact-job employer receipt, or a production
security assessment.

# Private gateway and approval recovery staging drills — 2026-11-29

These are synthetic staging checks for code merged to `main` at
`247a03315042b41235218cc2fd7a3a0cc64e7189` (#365). The fake image and
gateway stack were built from reviewed PR commit `b927f8d` before that merge;
the recovery stack was deployed afterward from merged `main`. Neither drill
used a job seeker's profile, reached an employer, or enabled real submissions.

## Private fake gateway

- Built the fake gateway image in AWS CodeBuild run
  `openapply-staging-synthetic-gateway-image:fe86e0ac-9cbb-4ef3-a3cd-444519c8c674`.
  The stack-owned buildspec verified the source archive SHA-256
  `2aaca2792fbf4264382dc04abb74d63d405a2dd9d175b071b028575bc43de527`
  and checked that its `SOURCE_REVISION` marker equaled
  `b927f8d49c88ce3b75ac73b6b168f902d4792b9c` before building. This
  marker check does not independently prove Git provenance. ECR image digest:
  `sha256:c4f98728205ef4c3649132a553e402eedcc5c2dd7c3ec240356632623e92ffaf`.
- Created the NAT-free `openapply-staging-reviewed-isolation` network. Its
  `subnet-0be8207a4c945827e` route table had only the VPC local route and
  the regional S3 gateway endpoint route, with no NAT or internet route. The
  reviewed task security group had only private endpoint and S3 egress.
- The deployed topology preflight passed before the task launch. The client
  task used that exact isolated subnet and security group with
  `AssignPublicIp=DISABLED`.
- The first client task exited 1 because the disposable drill token was stored
  with a trailing newline. A diagnostic task showed both unauthenticated and
  authenticated reads returned 403. The token was rotated to a 64-character
  value without a newline, and the fake gateway service was redeployed.
- The repeated client task
  `546c703da6d54dabb4c8d5fe04afe3fc` exited 0 on the pinned image. Its
  log contained `Synthetic private gateway drill passed`, meaning it checked
  unauthenticated GET rejection, authenticated GET and HEAD success, and POST
  rejection against the fake fixture.

The private gateway is a disposable network and method test. It does not test
the real browser task, employer-site access, employer POST, receipt capture, or
an autonomous application. The rollback change set reached `UPDATE_COMPLETE`
on `openapply-staging-synthetic-gateway`, removing the fake ECS service,
internal load balancer, task definitions, temporary network edges, and secret
endpoint. The disposable secret was scheduled for deletion with a seven-day
recovery window. The `openapply-staging-reviewed-isolation` stack also reached
`UPDATE_COMPLETE` with `EnableReviewedIsolation=false`; the gateway stack has
`EnableSyntheticGateway=false`, and the ECS cluster has zero running tasks.

## Approval artifact recovery

- Deployed `openapply-staging-approval-recovery` from the merged commit with
  `EnableSchedule=false` and `EnableReservedConcurrency=false`. The actual
  EventBridge rule state was `DISABLED`. The deployed Lambda code digest matched
  the reviewed bundle, SHA-256
  `9124c4a53fe541e2810b5414a868e6a2d463d15c9b176c27b69b1cc35221df75`.
- The due-index preflight passed all six gates; the due query returned zero
  before seeding. Two dedicated synthetic approval attempts and 96-byte fake
  S3 objects with SSE-S3 (`AES256`) were added: one expired and one future-due
  control. These were not candidate-envelope encryption tests.
  The due index showed only the expired attempt.
- One scheduled-event-shaped manual Lambda invocation returned HTTP 200 with
  no function error: `due=1`, `claimed=1`, `purged=1`, `failed=0`, `skipped=0`.
  CloudWatch EMF reported `ApprovalRecoveryDue=1`, `Failed=0`, and
  `HasMoreDue=0`. The expired attempt advanced from pending to reconciling,
  incremented its recovery pass, removed its lease token, and lost its exact
  S3 object versions and markers. The control attempt and artifact stayed
  unchanged.
- Both synthetic attempts and the control artifact were conditionally removed.
  Final consistent reads and S3 prefix listings were empty, and the due index
  again returned zero. The recovery schedule stayed disabled.

This verifies one manual synthetic recovery pass and cleanup. It does not
establish production scheduling, real encrypted job-seeker handoff recovery, or
safe employer submission after a crash.

Separate [two-job-seeker backlog](./aws-two-seeker-drill-evidence-2026-11-29.md)
and [synthetic submit crash](./aws-synthetic-crash-evidence-2026-11-29.md)
drills cover the bounded launcher and no-duplicate synthetic click behavior.
Neither those drills nor these gateway/recovery checks constitute a real
employer submission test.

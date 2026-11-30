# Fictional A/B acceptance on AWS Fargate — 2026-11-30

This is a **loopback-only diagnostic**, not a real job application or a production browser run.

## Reviewed image and task

- Source: tracked files from merged PR #437 commit `b1e37d0b325330d3128ea4c8bd81752155a8e983`, archived with `git archive`; SHA-256 `82a40394993f4547e1958ebcccec968c6f9d3df33e4243a3e88fff0892c9e88e`. No private applicant input or local untracked file entered the archive.
- The first CodeBuild attempt failed before Docker because its role allowed only the previous S3 source key. A reviewed CloudFormation change set changed the project source and exact-key `s3:GetObject` permission; the second build `openapply-staging-browser-image:49924dec-2dbb-44b1-b4ef-ecc15fdd83b3` succeeded. The source archive remains encrypted in the versioned staging S3 bucket because the build project pins that object; the temporary local archive was removed.
- ECR image: `205064803661.dkr.ecr.us-east-1.amazonaws.com/openapply-staging-browser@sha256:620be872f2a5bdbfb0c4dcf62b4c68079297805665a09e307efa849b89adf98d`. The smoke stack update added only the fictional task definition and replaced the prior diagnostic task definition. The fictional task definition is `openapply-staging-browser-fictional-acceptance:1`, with no task role, public IP, queue binding, or employer endpoint. `OPENAPPLY_SUBMISSION_MODE=disabled`.

## Run and result

- Ran `scripts/aws-fictional-acceptance-drill.sh` with `--run` against private subnet `subnet-06b2b1b04558b830b`. The script verified zero running and pending tasks before launch.
- ECS task `arn:aws:ecs:us-east-1:205064803661:task/openapply-staging-browser/90636ed5ca2447cc899e81c7d1e7474a` started at `2026-11-30T06:42:47Z`, stopped at `06:43:20Z`, and exited with code 0. Its task definition was the digest-pinned fictional task above.
- The `/openapply/staging/browser-smoke` CloudWatch stream `fictional-acceptance/fictional-acceptance/90636ed5ca2447cc899e81c7d1e7474a` records A waiting for a simulated human challenge while B completed. It later records A and B at `SUBMITTED`, fake exact-job receipts `FIX-0de3bf27ae58` and `FIX-b560a4ea14ed`, and `submitRequests` of exactly 1 for `application-a` and 1 for `application-b`.
- Post-run ECS inspection found the task `STOPPED`, cluster RUNNING=0 and PENDING=0, and no ECS service. The task's ephemeral network interface was removed. The local source ZIP was removed; the ECR image, pinned encrypted S3 source, task definition, and 14-day CloudWatch evidence remain for reproducibility.

## What this proves and does not prove

The demo orchestrator starts separate Node worker subprocesses. They exit and are restarted while the **same Fargate task** remains alive; task-local SQLite holds their checkpoints. A completes after B. This proves the fictional process-restart flow and one fake Submit per application in Fargate. It does **not** prove task replacement, durable cross-task DynamoDB/S3 recovery, an independently secured remote human handoff, an employer submission, or an exact employer receipt. The reviewed provider-material broker, cloud queue join, live-site validation, and public release gates remain separate work.

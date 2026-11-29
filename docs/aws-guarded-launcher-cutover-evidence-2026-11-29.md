# Guarded staging launcher cutover

Date: 2026-11-29 UTC. Source commit: `4f2816ecfe9c229c24771ed4dba2f574be0cd992` (merged PR #384). Account `205064803661`, region `us-east-1`.

The source disables the legacy browser-derived Greenhouse final POST at the launcher, task CLI, and direct runtime entry point. This cutover updated **only the staging launcher Lambda code**. It did not enable a real submission task, launch a browser task, or contact an employer.

## Preflight and artifact

The `openapply-staging-fargate-launcher` stack was `UPDATE_COMPLETE`. `EnableReviewedGreenhouseRuns=false`, `MaxConcurrentBrowserTasks=1`, and `EcsTaskDefinitionArn` pointed to `openapply-staging-browser-preview:2`. ECS listed zero `RUNNING` tasks. The launcher Lambda was `Active` with `LastUpdateStatus=Successful` and old `CodeSha256` `HfeggDbVwuGbQYWg+wUMiWZ6ocaLS+2/NLgjQBM30HU=`. The previous immutable code key is `staging/hosted-autonomous/a415447/fargate-launcher.zip`.

The Lambda bundle was built from the exact source commit with `npm run build:fargate-launcher-lambda`. Its `handler` export and the legacy-launch rejection were checked locally. The bundle was packaged as `aws-fargate-launcher-lambda.js` in a ZIP, matching the deployed handler layout. ZIP SHA-256: `6f9b4af67e6ef557e524ce9e7b0e4510ad3ba8cd29e7629c203f4d9af8d1419e` (base64 `b5tK9n5u9VflJM6eew5FEK07qM0p52KcID9NmvjRQZ4=`). It was uploaded create-only to `s3://openapply-staging-lambda-205064803661-us-east-1/staging/guarded-launcher/4f2816e/6f9b4af6/launcher.zip`; S3 returned the matching checksum and version `.hhpcKX4JMS.eTePf18xaQ0RS9o33nbn`.

## Narrow change sets

Changing only `CodeKey` against the original template produced a broad CloudFormation estimate: it also listed the EventBridge sweep rule target and a conditional replacement of the Lambda invoke permission. That unexecuted change set was deleted. A combined template/reference change also listed those resources and was deleted without execution.

To isolate the code change, the first executed change set, `launcher-freeze-references-only-4f2816e` (`e7f58481-8cec-4072-a10e-0a69bce5555c`), pinned the sweep target and permission `SourceArn` to their **already deployed exact physical ARNs**, leaving `CodeKey` unchanged. Its reviewed diff listed only `FargateSweepRule` Targets and `FargateSweepPermission` SourceArn. The stack reached `UPDATE_COMPLETE`. The rule target, permission source ARN, and both physical resource IDs remained identical to preflight; the rule remained enabled at one-minute cadence.

The fresh change set `guarded-launcher-code-after-freeze-4f2816e` (`49b20b98-8018-4ae7-b68d-40f4808f8011`) then listed exactly one change: `FargateLauncherFunction` `Code` Modify, `Replacement=False`. It was executed. The stack reached `UPDATE_COMPLETE`, and the Lambda reported `Active`, `LastUpdateStatus=Successful`, and `CodeSha256=b5tK9n5u9VflJM6eew5FEK07qM0p52KcID9NmvjRQZ4=`. The rule still targets the exact launcher Lambda and its resource policy still allows `events.amazonaws.com` only from the exact rule ARN.

Postflight retained `EnableReviewedGreenhouseRuns=false`, `MaxConcurrentBrowserTasks=1`, the preview task definition, and zero `RUNNING` ECS tasks. CloudWatch `AWS/Lambda` metrics for the launcher showed one invocation in each minute from 17:46 through 17:52 UTC after the code update completed at 17:45:22 UTC, with zero Lambda errors in those minute buckets. EventBridge still reported the sweep rule `ENABLED` at `rate(1 minute)` and targeting the exact launcher ARN. This confirms scheduled execution after cutover; it does not by itself prove a particular queue item was processed. No employer POST, payment, or job-seeker application was made.

## Reviewed task retirement and rollback

After the guarded launcher cutover, the separate `disable-unused-reviewed-task-4f2816e` change set (`e4506646-3aa0-456c-8854-90d64e18922a`) was reviewed and executed. It removed exactly the reviewed Greenhouse ECS task definition, its task and execution IAM roles, and its empty log group. The `openapply-staging-reviewed-greenhouse` stack reached `UPDATE_COMPLETE` with `EnableReviewedGreenhouseTask=false`, no outputs or managed resources. The old task revision `:3` is `INACTIVE`, both roles return `NoSuchEntity`, and the log group is absent. The launcher still selects the one-slot preview task with the real-submission switch off, and ECS lists zero running tasks.

If rollback is needed, update only `CodeKey` on the **current pinned-reference template** to the previous immutable key through a reviewed code-only change set. Retain the disabled real-submission switch, one-slot preview configuration, and deletion fences. The previous template and artifact key were retained for audit; restoring the old template references in the same change set would broaden the diff.

Re-enabling a reviewed browser task would require a new CloudFormation update with a newly built, digest-pinned image and a separate activation review. Do not restore the retired legacy image or task role to enable employer submission.

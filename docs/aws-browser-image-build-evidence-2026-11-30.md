# Pinned staging browser image build — 2026-11-30

This is evidence for an AWS CodeBuild image, not for a running application task or employer submission.

| Item | Observed value |
| --- | --- |
| Merged source commit | `79bd4a12a69d2a7b8d741ce774c65bf568b83491` (#466) |
| Source archive SHA-256 | `33c4792a04bfd11713d110a194bbf40b6b26ed3db59f3d1b3453e1310007d86f` |
| Source object | `browser-image/source-79bd4a12a69d2a7b8d741ce774c65bf568b83491-33c4792a04bfd11713d110a194bbf40b6b26ed3db59f3d1b3453e1310007d86f.zip` |
| S3 object version | `wwDDWfHB6eQxRR.af7BuusfWYJCRm1Jg` |
| CodeBuild run | `openapply-staging-browser-image:f76bc47e-3661-41b5-a48c-d7c02dbe768d` — `SUCCEEDED` |
| ECR image digest | `sha256:5afd2febbd5167f255bc8e440e88a6b7c387b638547dba137189c81e59959b85` |

The archive was generated twice from the merged Git commit in separate temporary directories. The two 1,769,327-byte ZIP files matched byte for byte and had the same SHA-256. An archive path inspection found 904 entries and no résumé, cookie, credential, database, or key file paths; the only flagged binary files were three app icons. The versioned staging source bucket reported AES256 server-side encryption. The CloudFormation change set modified only the existing CodeBuild project and its IAM role in place. The stack reached `UPDATE_COMPLETE` with the full commit and archive digest parameters.

CodeBuild's pre-build phase succeeded after downloading and checking the source archive SHA-256 and `SOURCE_REVISION` marker. Build and post-build phases succeeded; the ECR repository reported the digest above for the full commit tag. Task definitions must use the digest URI, never the mutable tag.

## Loopback-only Fargate diagnostic on the new digest

The existing browser smoke stack was updated through a change set that replaced only its two diagnostic task definitions with revisions pinned to the new digest. The fictional task definition `openapply-staging-browser-fictional-acceptance:2` has no task role, no public IP, `OPENAPPLY_SUBMISSION_MODE=disabled`, and an opt-in fictional mode. Its read-only preflight passed before the one-off drill.

Task `818874683c7b42d0b3ba2fc4a92ef27f` ran on 2026-11-30, stopped with exit code 0, and left the browser cluster at zero running, zero pending tasks, and zero services. The CloudWatch stream `fictional-acceptance/fictional-acceptance/818874683c7b42d0b3ba2fc4a92ef27f` reports A parked for a simulated human challenge while B completed, then one loopback fake Submit and an exact fixture receipt for each application after worker subprocess restarts. No employer endpoint or real applicant data was used.

**Not established:** The drill restarted worker processes inside one Fargate task with task-local SQLite. It did not replace the Fargate task, exercise shared DynamoDB/S3 state for the material path, launch an owner-material task, or send an employer application. The build project's caller-side override permissions still need the policy review tracked in #474. The next gate is a separately reviewed digest-pinned owner-material task definition and cross-task restart drill.

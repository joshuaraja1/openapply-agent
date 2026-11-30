# Browser container staging check

The default command runs a local HTML smoke test through the existing owned
Chromium runtime. It neither processes a candidate nor submits an application.
CI builds it and starts it as a non-root user with a read-only image filesystem
and temporary writable directories. Nothing in this check needs a candidate
key, site session, or AWS credential.
CI also runs `OPENAPPLY_CLOUD_TASK_MODE=fixture` in the same isolated image.
That diagnostic exercises the synthetic browser form and receipt verifier
with disposable hardcoded data, still without AWS or employer traffic.

The image also has a separate **fictional A/B acceptance** mode, disabled by
default. It runs the compiled local demo in the same non-root image with
`OPENAPPLY_CLOUD_TASK_MODE=fictional-acceptance`,
`OPENAPPLY_CLOUD_ACCEPTANCE_ONLY=1`, and
`OPENAPPLY_SUBMISSION_MODE=disabled`. It starts a loopback fictional ATS,
parks A for a simulated challenge, submits B to that fixture, restarts the
worker process, and resumes A once. It creates two job-bound fictional PDFs
and correlates two fake mailbox requests. No AWS credentials, real applicant,
real mailbox, or employer connection is used. CI runs this mode with Docker
networking disabled. It is an image acceptance test, not the hosted production
application workflow or a deployed Fargate task.

There is an opt-in **synthetic-only** queue mode for a disposable staging
candidate. Set `OPENAPPLY_CLOUD_TASK_MODE=synthetic`,
`OPENAPPLY_CLOUD_SYNTHETIC_ONLY=1`, and
`OPENAPPLY_ENABLE_CLOUD_QUEUE_TASK=1`, plus `AWS_REGION`,
`OPENAPPLY_RUN_LEDGER_TABLE`, `OPENAPPLY_ENTITLEMENT_TABLE`,
`OPENAPPLY_ARTIFACT_BUCKET`, `OPENAPPLY_ARTIFACT_KMS_KEY_ARN`, and
`OPENAPPLY_APPLICATION_QUEUE_URL`, `OPENAPPLY_ARTIFACT_BROKER_ARN`, and the
launcher-only `OPENAPPLY_CANDIDATE_ID`, `OPENAPPLY_RUN_ID`, and
`OPENAPPLY_RUN_CAPABILITY`. The task receives at most one message and
exits. It accepts only the `synthetic` / `fixture` job identity; the browser
intercepts the `.invalid` fixture host and blocks every other request. The
reviewed profile must belong to the run's candidate and contain explicit
automation consent. The existing queue handler checks current billing and
consent, writes the durable submit intent before the one final click, verifies
an exact requisition receipt, then acknowledges SQS. Browser and plaintext
profile temporary files are closed/removed on every return path.

The image is **not a production application worker**. The integrated staging
task definition in `deploy/aws/synthetic-queue-task.yaml` supplies the broker,
queue and table configuration, while the launcher supplies one run capability.
Its task role has no direct S3 or KMS grants. The task definition and launcher
remain disabled by default. A live Fargate kill/retry and deletion drill is
still required before enabling synthetic queue mode in AWS. The shared SQS
queue can deliver a different candidate's message to a run-scoped task, so
this staging slice is limited to one disposable candidate/run at a time until
queue routing is made exact; a scope mismatch stays unacknowledged.
No real-site mode exists in this image. A later provider adapter needs a reviewed official
lead URL, a login handoff, long-run lease/SQS visibility renewal, provider
receipt proof, and a separate security review.

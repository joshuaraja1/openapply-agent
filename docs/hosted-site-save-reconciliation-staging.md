# Hosted site-save recovery in staging

`deploy/aws/hosted-site-save-reconciliation-staging.yaml` defines a disabled
Lambda and a disabled five-minute EventBridge schedule. The handler has no
public route and accepts no candidate ID from an event. It reads at most 25
due saving intents per pass, advances a durable cursor before side effects,
and fails the invocation if any row cannot be settled or aborted. A broken row
remains due and is retried when the cursor wraps.

The stop port checks the exact bound ECS task ARN, cluster, reviewed sign-in
task definition, `openapply-candidate-id` tag, and `openapply-purpose=site-sign-in`
tag. It reports success only after ECS returns `STOPPED`. Missing task metadata,
unknown states, and slow stops leave the intent due and the encrypted object
intact. The sign-in launcher must set those tags and bind the exact task ARN
before consent; that launcher is not yet implemented.

Before enabling the function or schedule, review and pin the immutable Lambda
ZIP version and SHA-256, confirm the separate sign-in task definition and its
tagging/ARN binding, verify the private bucket's versioning and KMS key,
exercise a late-upload and deletion race with disposable staging accounts,
and prove both owner and application browser tasks reach ECS `STOPPED` before
S3 version purge. Connect an alert to Lambda errors and inspect the due-index
cursor after a failed row. The account deletion worker still needs complete
site-registry and intent cleanup before this can be used by real job seekers.

No BrowserOS Neo cookies, password-manager entries, cache, or prior application
history are imported by this recovery process.

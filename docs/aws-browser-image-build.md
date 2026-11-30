# Browser image build in AWS

Job seekers do not run Docker or Chromium on their devices. The installable
OpenApply web app talks to the hosted API; AWS CodeBuild builds the browser
container, ECR stores it, and Fargate runs it on demand. A local Docker build
is optional developer verification and is not part of deployment.

`deploy/aws/browser-image-build-staging.yaml` is the reviewed staging build
project. It is **not** the real-submission enable switch. Its IAM role reads
one source object and pushes only to the staging browser ECR repository. The
stack owns the inline build commands, downloads the exact source object,
verifies its SHA-256 before extraction, and checks the full commit marker.
Neither an uploaded buildspec nor a mutable ECR tag is trusted as a runtime
source pin.

After the desired browser changes have merged into `main`:

1. From a clean worktree, run
   `scripts/aws-browser-image-source.sh <full-merged-commit-sha> <temporary-output-directory>`.
   The script refuses a revision outside `origin/main` and archives only
   committed files. Record its `source_revision`, `source_sha256`, and
   `source_key` output. Before upload, independently recreate the archive from
   the exact merged commit in another temporary directory and compare its
   SHA-256 with the first archive. Reject a mismatch; the archive must be the
   unmodified bytes generated from that Git tree plus `SOURCE_REVISION`.
   Review the archive contents for private input before uploading; no private
   profile, résumé, cookies, or credentials belong in the source tree.
2. Upload that archive to the versioned, encrypted staging code bucket at the
   emitted `browser-image/source-<sha>-<archive-sha256>.zip` key. Update the
   `openapply-staging-browser-image-build` CloudFormation stack via a reviewed
   change set with `SourceBucket`, `SourceKey`, `SourceRevision`,
   `SourceSha256`, and the fixed `RepositoryName`. The source key, commit,
   and archive hash must all match. The update changes only the build project
   and its exact-object read permission; it does not start a Fargate task.
3. Start `openapply-staging-browser-image` in CodeBuild and wait for
   `SUCCEEDED`. Read the resulting ECR image digest, then use the full
   `.../openapply-staging-browser@sha256:<digest>` URI in a separately reviewed
   disabled-by-default task definition. Never use the mutable commit tag in
   ECS. Remove the temporary local archive after verifying the staged build
   evidence; leave the pinned S3 object for reproducibility.

The marker and archive hash bind the uploaded bytes; by themselves they do
**not** prove those bytes equal a merged Git tree. The operator's independent
recreation and comparison provides that check. This does not verify
third-party package integrity. The reviewed merge commit, archive manifest,
CodeBuild log, and digest-pinned ECS task definition remain separate evidence.
The browser image still requires a cloud task replacement drill and a guarded
real-site validation before any employer submission can be enabled.

# Owner-material cloud launcher (staging)

The disabled `aws-owner-material-launcher-lambda` starts the `owner-material` Fargate task. It uses the same atomic, single-slot reservation as the existing owner-read launcher, but writes `purpose=provider-material` on the exact run row. The browser task role receives only private read and broker API access; it gets no direct shared ledger, S3, KMS, or signing-secret grant. The launcher passes the candidate, run, lease, private endpoint, artifact, and public-key configuration to the task. It does not pass a signing private key.

`deploy/aws/owner-material-launcher-staging.yaml` defaults to no resources and a disabled launch switch. Its operator-only Lambda accepts an exact launch event or a stop event. The scheduled sweep reconciles revoked, expired, and ambiguous tasks even when launching is disabled. An uncertain ECS launch keeps the slot reserved until ECS proves the task stopped or absent. The two launcher modes share one staging slot, so only one mode can be active at a time.

`npm run build:owner-material-launcher-lambda` packages the `index.handler` ZIP. The deployment helper accepts only an immutable versioned ZIP whose SHA-256 matches the reviewed manifest and only prepares a disabled CloudFormation change set; it never executes that change set.

The candidate deletion API now accepts separate owner-read and owner-material launcher ARNs and invokes both stop bridges before purging. Both must be enabled in the onboarding stack if both task modes can run. If either bridge fails or reports `pending`, deletion remains blocked. Before activating material tasks, enable the material stop bridge and run a deletion drill while a material task is active. The deletion store also checks the shared slot and blocks purging until it is released.

Cloud activation also needs the separate material-role Greenhouse read API authorization, exact private read and broker DNS/network checks, immutable reviewed image and Lambda ZIP, task stop and retry drills, and a joined sender/receipt test. No real employer POST is enabled by this launcher.

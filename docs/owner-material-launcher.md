# Owner-material cloud launcher (staging)

The disabled `aws-owner-material-launcher-lambda` starts the `owner-material` Fargate task. It uses the same atomic, single-slot reservation as the existing owner-read launcher, but writes `purpose=provider-material` on the exact run row. The browser task role receives only private read and broker API access; it gets no direct shared ledger, S3, KMS, or signing-secret grant. The launcher passes the candidate, run, lease, private endpoint, artifact, and public-key configuration to the task. It does not pass a signing private key.

`deploy/aws/owner-material-launcher-staging.yaml` defaults to no resources and a disabled launch switch. Its operator-only Lambda accepts an exact launch event or a stop event. The scheduled sweep reconciles revoked, expired, and ambiguous tasks even when launching is disabled. An uncertain ECS launch keeps the slot reserved until ECS proves the task stopped or absent. The two launcher modes share one staging slot, so only one mode can be active at a time.

The candidate deletion API currently calls one configured owner launcher ARN. Before activating material tasks, point that stop bridge to the material launcher, disable the older owner-read launcher, and run a deletion drill while a material task is active. Do not use the material launcher while the deletion bridge still points at the older launcher. The deletion store checks the shared slot and blocks purging until it is released.

Cloud activation also needs the separate material-role Greenhouse read API authorization, exact private read and broker DNS/network checks, immutable reviewed image and Lambda ZIP, task stop and retry drills, and a joined sender/receipt test. No real employer POST is enabled by this launcher.

# Isolated site login launcher (disabled staging contract)

This branch adds a one-slot Fargate launch contract for a job seeker's explicit
site connection. It does not create the task definition, private API Gateway
method, live browser view, or website sign-in. No BrowserOS neo profile,
cookie database, cache, or saved password is copied to AWS.

The account-side launcher checks the job seeker's permanent deletion marker,
an exact pending handoff, absence of a prior site session, and the free global
staging slot in one DynamoDB transaction. It starts a task from the dedicated
`openapply-staging-site-login` task-definition family with public candidate,
handoff, and site tags. The `openapply-purpose=site-sign-in` and
`openapply-candidate-id` tags match the save reconciler's owner-stop contract.
ECS task overrides carry no signing private key,
browser state, or password. A lost RunTask response leaves the slot reserved;
the launcher does not start a second browser for the same handoff.
On redelivery, a transactional read rechecks the deletion marker, pending
unexpired handoff, exact reservation, and slot before returning a task.

The site-login task generates a fresh Ed25519 key and nonce **inside the
container**. A future private AWS_IAM API method must pass AWS's authenticated
assumed-role ARN and VPC endpoint ID to the registration handler. The handler
derives the task ARN from that identity, describes the running task, checks the
exact cluster, task definition, task role,
purpose/candidate/handoff/site tags, and reads
the strongly consistent admitted `started` launch row. It then binds only the public key
and nonce to the exact pending intent. The private key stays in task memory and
can sign a capture only for that job seeker, handoff, site, task, time, and
browser-state digest. The account API never accepts browser state.
AWS documents the [ECS task-role session identity](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/security-iam-roles.html)
used to derive the task ID; the private route must still enforce IAM and the
VPC endpoint before trusting its request context.

Before enabling this path:

1. Require the atomic deletion-fenced `bindOwnerTask` implementation from the
   site-session deletion work, and recheck the deletion marker on late start.
2. Add a dedicated task definition/image entry point, private registration
   route with exact task-role IAM/VPCE policy, and an IAM-signed task client.
   Prove a direct Lambda Invoke or another ECS task cannot forge API Gateway's
   authenticated request context.
3. Add a private, authenticated live browser handoff and user click for Save.
   Never log private registration or capture events.
4. Schedule `reconcileSiteLoginSlot` and wire
   `stopCandidateSiteLoginTasks` and `EcsExactSiteSignInTaskStop` into deletion.
   Routine sweeps leave a healthy, unexpired started handoff running. The library discovers a task
   after an ambiguous RunTask response using the deterministic start marker,
   verifies its exact definition and tags, requests stop, and releases the slot
   only after ECS reports `STOPPED`. If no task is found, it retains the slot
   because an uncertain launch may still appear. The scheduled retry and
   operator alert are not wired yet. A failed late-start fence must stop the
   task and retain a retryable cleanup pointer.
5. Drill task startup, MFA handoff, expired intent, deletion during sign-in,
   aborted upload, repeated request, and candidate isolation in staging.

Until those gates pass, this remains a library and must not be exposed as a
working cloud sign-in or used for employer applications.

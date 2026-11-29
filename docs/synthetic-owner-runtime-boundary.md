# Synthetic owner runtime boundary

The `synthetic-owner-runtime-staging.yaml` stack is **disabled by default**.
When enabled for a controlled drill, it registers an ECS Fargate task definition
but creates no ECS service, schedule, or running task. The image must be pinned
by digest. Its fixed command runs a synthetic probe through a PID-1 watchdog;
there is no employer POST, signing key, candidate data, or access to the
application journal. The task role has no policies. The separate execution role
can only pull the pinned browser image and write its own logs. The reviewed
browser task is not granted the owner role.

The watchdog kills the synthetic child process group after 880 seconds and
gives five seconds to reap it. The receipt deletion hold is 960 seconds, so the
process deadline leaves a margin. This is a **process limit**, not a proven
independent task lifetime limit. Before any real capture owner is activated,
an independent controller must schedule and verify `ecs:StopTask` no later
than 900 seconds from `RunTask`, even if the process or host hangs. A missing
or failed stop schedule must prevent launch. Prove an actual 960-second late
write and deletion race rather than advancing timestamps in a fixture.

The owner task security group has only TCP edges to private AWS endpoints,
the S3 gateway endpoint prefix list, and the private synthetic gateway
listener. It has no NAT route or public IP when launched in the reviewed
isolated subnet. This blocks ordinary public HTTP, WebSocket, and UDP egress.
**It does not prove DNS isolation:** AmazonProvidedDNS can bypass security
group egress rules. A real capture owner needs a dedicated VPC or a reviewed
Route 53 Resolver DNS Firewall policy with exact allow rules and a live proof
that arbitrary DNS queries, WebRTC, UDP, redirects, and popups cannot reach
unapproved destinations. The synthetic gateway also has no employer POST.

The next integration must provide a separate owner signing role and current-run
read only after a private control-plane interface, key rotation, exact-job
binding, deletion coordination, and independent egress/runtime proofs are in
place. Do not pass an owner signing secret or role to the browser worker.

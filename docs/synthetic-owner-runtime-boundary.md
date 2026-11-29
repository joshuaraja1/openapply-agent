# Synthetic owner runtime boundary

The `synthetic-owner-runtime-staging.yaml` stack is **disabled by default**.
When enabled for a controlled drill, it registers an ECS Fargate task definition
but creates no ECS service, schedule, or running task. The image must be pinned
by digest. Its fixed command runs a synthetic probe through a PID-1 watchdog;
there is no employer POST, signing key, candidate data, or access to the
application journal. The task role has no policies. The separate execution role
can only pull the pinned browser image and write its own logs. The reviewed
browser task is not granted the owner role.

The watchdog kills the synthetic child process group after 720 seconds and
gives five seconds to reap it. The receipt deletion hold is 960 seconds, so the
process deadline leaves a margin. This is a **process limit**, not a proven
independent task lifetime limit. Before any real capture owner is activated,
the separate `synthetic-owner-stop-watchdog-staging.yaml` stack can create a
dedicated owner ECS cluster and a once-per-minute Lambda sweep, both disabled
by default. The sweeper scans only the synthetic owner task family in that
dedicated cluster and immediately stops a non-current revision. It stops the
current revision at 600 seconds from ECS `createdAt`,
or immediately if its synthetic mode or UUID lease tag is absent or differs
from ECS `startedBy`. This is an
independent controller, but a scheduled sweep is not a hard delivery guarantee:
its activation requires measured schedule latency and an alert for missed
invocations. These earlier deadlines need a repeat live StopTask and late-write
drill before any owner can send; the first drill stopped only 31.572 seconds
before the 900-second receipt boundary. A missing or failed stop controller must prevent launch. Prove
an actual 960-second late-write and deletion race rather than advancing
timestamps in a fixture.

The owner task security group has only TCP edges to private AWS endpoints and
the S3 gateway endpoint prefix list. The task's VPC, subnet, endpoint group,
and prefix list come from dedicated stack exports. It has no NAT route or
public IP when launched in the reviewed isolated subnet. This blocks ordinary
public HTTP, WebSocket, and UDP egress. AmazonProvidedDNS can bypass security
group egress rules; the dedicated VPC therefore uses a Route 53 Resolver DNS
Firewall exact-service allowlist and wildcard deny. A live proof that arbitrary
DNS queries, WebRTC, UDP, redirects, and popups cannot reach unapproved
destinations is still required. The shared-VPC synthetic gateway is not
connected to this task and has no employer POST.

The next integration must provide a separate owner signing role and current-run
read only after a private control-plane interface, key rotation, exact-job
binding, deletion coordination, and independent egress/runtime proofs are in
place. Do not pass an owner signing secret or role to the browser worker.

The synthetic owner task can be launched only into the watchdog stack's
dedicated cluster, with `openapply:owner-runtime=synthetic` and a fresh
`openapply:owner-lease` UUID tag matching ECS `startedBy`, while the schedule
is confirmed `ENABLED`.
The watchdog Lambda ignores its event payload and binds to stack-owned cluster
and task-definition ARNs. A future launch API must fail closed if these
preconditions cannot be read back and must never launch into the shared
preview cluster.

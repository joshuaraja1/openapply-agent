# Cloud site-login handoff architecture

Status: **design only; no public handoff, browser session import, or employer
submission is enabled.** This describes the interactive sign-in path needed
before `Connect site` can be switched on. It is separate from the owner-read
task that currently fetches and discards an exact Greenhouse page.

## Decision

Use one small, authenticated WebSocket gateway service behind an HTTPS
Application Load Balancer (ALB). The gateway forwards a short-lived session to
one exact, private Fargate Chromium task. Cloudflare remains the public
sign-in/API front door and proxies the WebSocket upgrade to the ALB. Browser
tasks start only for an approved handoff or application run and stop when idle;
the gateway and ALB are the fixed baseline capacity. This avoids a target
group or public IP for every job seeker task.

```text
job seeker browser
  -> Cloudflare Worker (Cognito identity, exact handoff, one-use ticket)
  -> HTTPS ALB -> small WebSocket gateway
  -> private task IP:port -> one isolated Fargate Chromium context
  -> private capture Invoke -> signed, encrypted site-session save
```

The gateway may route to a task only after independently checking the ticket,
the strongly consistent handoff and deletion rows, and ECS `DescribeTasks` for
the exact running task ARN, task definition, cluster, candidate, site, purpose,
and private ENI. It uses the ENI address returned for that task, never a client
supplied host. The browser task has no public IP; its security group accepts
the interactive port only from the gateway security group. No DevTools port,
VNC server, shell, or raw browser-control endpoint is internet reachable.

This is a specific inference from current platform capabilities: [Fargate
gives each task a private ENI](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html),
[ALB supports WebSocket upgrades](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/load-balancer-listeners.html),
and [Cloudflare supports proxied WebSockets](https://developers.cloudflare.com/network/websockets/).
It must still pass a deployed latency, reconnection, and isolation drill.

## Exact handoff flow

1. The signed-in job seeker chooses one supported site. The account API
   verifies the subject, active account, exact canonical site, and absence of
   `DELETED`, then creates a short-lived, candidate-scoped intent. The intent
   UUID is a locator, not a bearer capability.
2. The one-slot staging launcher reserves a durable slot and starts a
   dedicated site-login task with a deterministic ECS client token and exact
   candidate/site/handoff/purpose tags. Lost `RunTask` responses retain the
   slot until task discovery proves whether an exact task started. A later
   production pool can expand the same bounded per-job-seeker rule.
3. The task generates its own ephemeral capture signing key. The trusted
   launcher verifies its ECS identity before binding its public key, nonce,
   and task ARN to the pending intent. The private key never enters the
   Cloudflare Worker, public page, gateway, DynamoDB row, or support tools.
4. The authenticated account API issues a one-use, at most 60-second
   WebSocket ticket bound to candidate ID, handoff ID, exact site, exact ECS
   task ARN, and a random connection nonce. Deliver it in a `Secure`,
   `HttpOnly`, `SameSite=Strict` cookie scoped to this handoff's stream path;
   browser WebSocket APIs cannot set a custom `Authorization` header. On the
   upgrade, the Cloudflare Worker checks the exact `Origin`, atomically
   redeems the ticket with the account service, strips the cookie, and sends
   the gateway a signed internal assertion for this one upgrade. It binds a
   unique assertion ID, a fresh upgrade nonce, method, canonical stream path,
   checked `Origin`, candidate, handoff, site, and task ARN, with an expiry of
   at most 15 seconds. The gateway verifies the assertion signature, audience,
   all bound request fields, and current handoff/deletion state, then atomically
   consumes its assertion ID before opening the task connection. A second
   upgrade with the same assertion fails even if the first socket closes; a
   reconnect requires a fresh ticket and assertion. A direct ALB request
   cannot mint the assertion. Do not put the ticket, assertion, or nonce in a
   URL, referrer, analytics event, or access log.
5. The gateway resolves the verified task's private ENI and forwards only
   bounded visual frames and bounded pointer, keyboard, and scroll messages.
   The task owns Playwright and exposes a purpose-built interaction protocol;
   it never exposes CDP or arbitrary navigation commands. The displayed UI
   shows the task-reported current origin. A new origin or identity-provider
   redirect pauses and requires an explicit user decision; a closed-root,
   CAPTCHA, or MFA challenge is handled by the person, never bypassed.
6. The person signs in inside the remote browser view. OpenApply's page does
   not ask for the site's password in its own form. Its trusted transport
   still carries interaction events, so no passwords, keystrokes, screenshots,
   page HTML, tokens, or cookies may enter gateway, ALB, Worker, ECS, or
   application logs. The gateway must not persist frames. A later security
   review should decide whether application-layer encryption from the user's
   browser to the task is required before broad beta.
7. **Save session for this site** is a separate authenticated click. It
   records consent in the exact intent. The private capture transport bounds
   its raw body before JSON parsing and validates the task-bound Ed25519
   proof. The save transaction checks the deletion marker and exact intent,
   writes only host-scoped browser state to the candidate KMS vault, and
   retains a recovery pointer until ECS confirms the sign-in task `STOPPED`.
   After that stop, the consented vault state remains available to later
   authorized runs for this job seeker and site, subject to its retention
   deadline; the ephemeral task profile and capture buffer are removed.
8. A socket disconnect, handoff timeout, or loss of live authorization closes
   the stream and requests task stop. The reconciler waits for exact ECS
   `STOPPED`, revokes the handoff registry row, and removes transient task
   state. **It does not delete a previously saved, consented site session.**
   An explicit **Disconnect site** action, account deletion, or the saved
   session's retention expiry fences new uses, waits for every exact task and
   in-flight writer to stop, then purges all encrypted object versions and
   session registry rows. Any ambiguous stop or write remains due for
   reconciliation and blocks deletion completion.

BrowserOS Neo remains a local browser used by the local workflow. Its
password manager, cookies, cache, downloads, and user-data directory are not
mounted in Fargate. The cloud task begins with a separate profile and the
job seeker signs in once per supported site. Browser history is not evidence
that an application was submitted; earlier applications need a reviewed
import of employer receipts or an authorized provider export.

## Session and capacity limits

- One interactive socket and one browser task per candidate/site handoff;
  the initial staging pool remains one global task. Add slots only after a
  two-job-seeker isolation/backlog drill and a measured cost budget.
- The ticket is single-use and short-lived; a reconnect requires a fresh
  ticket tied to the same still-running task and intent. A changed task ARN,
  deletion marker, expired intent, or revoked entitlement denies reconnect.
- The gateway's assertion redemption is a separate one-use boundary from the
  public ticket redemption. Its conditional consume must be shared across
  gateway replicas and survive a restart; a process-local cache is insufficient.
  The accepted assertion is bound to the one upgrade and cannot authorize a
  second socket, a different path, origin, task, or candidate.
- A sign-in task has an absolute lifetime, an idle timeout, and a maximum
  frame rate and message size. Ping/data frames must stay within the
  configured ALB idle timeout; its default is 60 seconds and is adjustable
  [in AWS](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html).
- Browser tasks scale to zero with no queue work. The gateway is fixed
  capacity and should be measured separately from per-task Fargate cost.
  Do not claim the entire control plane scales to zero.
- Cloudflare can close a WebSocket during network updates, so reconnect and
  task ownership checks are mandatory; a socket close alone is not evidence
  of session deletion. [Cloudflare WebSocket behavior](https://developers.cloudflare.com/network/websockets/).

## Why this transport first

| Option | Fit for the first staging handoff |
| --- | --- |
| ALB plus small gateway | Native WebSockets, private Fargate tasks, stable routing and explicit IAM/VPC boundary. Has an ALB and gateway baseline cost. |
| Cloudflare Tunnel to a gateway | Also supports WebSockets and avoids a public AWS origin, but requires an always-on `cloudflared` connector and a reviewed outbound route from the VPC. The current owner network is deliberately restricted; do not widen it merely to add a tunnel. [Tunnel fundamentals](https://developers.cloudflare.com/tunnel/concepts/) and [WebSocket support](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/). |
| Kinesis Video Streams WebRTC | Provides signaling and TURN, but its STUN/TURN and UDP/TCP connectivity introduce a new media and egress boundary for the current restricted VPC. Reconsider only if measured WebSocket frame latency is inadequate. [Kinesis WebRTC architecture](https://docs.aws.amazon.com/kinesisvideostreams-webrtc-dg/latest/devguide/kvswebrtc-how-it-works.html). |

Do not use the Cloudflare MCP authorization or copy Neo's raw profile for
this handoff. Neither is a runtime dependency.

## Activation sequence and evidence

1. Build a non-root browser task interaction server and gateway with strict
   schemas, frame/message bounds, TLS on every hop, no frame logging, and
   exact task identity checks. Pin immutable images and gateway/Lambda ZIPs.
2. Provision the gateway/ALB and private task security group with switches
   off. Verify a direct ALB request, foreign candidate ticket, replayed
   ticket, replayed gateway assertion (including simultaneous upgrades on two
   gateway replicas), changed upgrade nonce/path/origin, wrong task, expired
   intent, and cross-site redirect all fail.
3. Run a synthetic two-job-seeker test: duplicate starts, lost `RunTask`
   response, reconnect, gateway restart, task crash, deletion during login,
   and a slow save. Prove no other job seeker's screen or cookies are visible,
   no orphan task survives, no state is purged while a writer may still
   commit, ordinary socket closure preserves a consented saved site session,
   and explicit **Disconnect site** purges it only after exact task stop.
4. With explicit consent, sign in to one supported real site, perform MFA
   manually, save, restart the browser task, and reuse only that site's
   encrypted state. Close the socket and verify the saved state remains;
   then invoke **Disconnect site** and confirm S3 versions and session
   registry rows are gone.
   Audit logs and traces for secret values and verify exact ECS `STOPPED`.
5. Independently review the deployed identity, origin, network, capture,
   deletion, and replay boundaries before beta. Keep employer Submit off
   until a separate exact-job receipt and crash/redelivery drill passes.

No approval to submit an application is inferred from connecting a site.

# Fictional browser-owner RPC proof

This slice keeps Playwright Chromium in a separate local process while short-lived
workflow workers exit and restart. It applies only to the loopback fictional ATS
fixture. It does not contact real employers or a mailbox.

`src/demo/browser-owner-cli.ts` starts the owner with a loopback fixture URL,
one fictional owner ID, and separate random worker and human bearer tokens supplied in environment
variables. The owner creates a private browser profile for each application and
exposes only bounded RPC commands: open/status, acquire or release a controller,
prepare, submit with an attempt ID, find a receipt, acquire or release handoff,
and resolve the visible simulated challenge. Workers receive no Playwright object,
profile path, debugging endpoint, or arbitrary browser-action command. Every
RPC request checks its role token and owner ID. Worker credentials cannot call
the simulated human challenge action. Controller and handoff tokens
are mutually exclusive; stale controller tokens are rejected. Parked sessions
consume a separate four-session default budget and expire after 30 minutes.

`RpcFixtureDriver` connects the SQLite demo journal to this process. Its durable
checkpoint stores a browser session ID. A later worker can reuse that same live
session. If a session has expired, preparation can open a new one and reconstruct
the form from the fictional server draft. Submission does not silently rebuild
an expired session. Receipt reconciliation can read the fictional site without
a live browser.

Run the focused real-Chromium proof with Node 22/24 and Playwright Chromium:

```bash
OPENAPPLY_BROWSER_E2E=1 npx vitest run test/demo-browser-owner-rpc.e2e.test.ts
```

The test starts an owner process, exits a worker after A parks, lets another
worker submit B, simulates a worker dying while it holds A's short lease, rejects
the stale token after expiry, performs an exclusive simulated human handoff,
and starts a later worker to submit A once. A second case joins the owner RPC
to the durable SQLite journal across three worker process lifetimes.
The owner retains the prepared PDF hash and rejects a changed résumé before
its fixture Submit click. Delayed controller and handoff checks prevent fixture
actions once their corresponding lease or handoff has expired.

This local proof has a single trusted fictional owner and a simulated handoff
action. It is not a production tenant-authenticated service, remote browser UI,
WebSocket gateway, or general ATS action API. The owner process itself is not
restart-durable; after an owner crash, the workflow must reconstruct a browser
from its saved checkpoint. Production deployment needs authenticated user
handoff, stricter network isolation, encrypted profile storage, owner recovery,
and independent security validation before any real submission is enabled.
The fixture Submit RPC currently trusts a worker-supplied attempt ID and does
not independently validate a journal-backed submit permit. It must not be
reused for a real employer site until the owner verifies a durable, scoped
submission authorization bound to the exact application, job, profile and
document versions, and attempt ID.

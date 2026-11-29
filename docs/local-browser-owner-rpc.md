# Fictional browser-owner RPC proof

This slice keeps Playwright Chromium in a separate local process while short-lived
workflow workers exit and restart. It applies only to the loopback fictional ATS
fixture. It does not contact real employers or a mailbox.

`src/demo/browser-owner-cli.ts` starts the owner with a loopback fixture URL,
one fictional owner ID, the `OPENAPPLY_DEMO_JOURNAL_PATH` SQLite journal, and separate
random worker and human bearer tokens supplied in environment variables. The owner
opens the journal read-only, creates a private browser profile for each application, and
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
actions once their corresponding lease or handoff has expired. A third case pauses
the fixture's review navigation, revokes user dispatch in the durable journal,
then confirms the final click is rejected with zero submission requests. The
owner also rejects a worker-supplied attempt ID with no matching durable intent.

This local proof has a single trusted fictional owner and a simulated handoff
action. It is not a production tenant-authenticated service, remote browser UI,
WebSocket gateway, or general ATS action API. The owner process itself is not
restart-durable; after an owner crash, the workflow must reconstruct a browser
from its saved checkpoint. Production deployment needs authenticated user
handoff, stricter network isolation, encrypted profile storage, owner recovery,
and independent security validation before any real submission is enabled.
The fixture Submit RPC requires a started journal attempt, `SUBMITTING` state,
matching owner/application/job/applicant/résumé path/reviewed PDF digest and
dispatch permission immediately before the click. Browser opening and
preparation require a `PREPARING` journal entry; a worker cannot reprepare the
form after the Submit intent. The local workflow creates `demo_user_controls`.
The check does not provide a distributed atomic fence between SQLite and an
external employer endpoint. A production submit still needs a server-enforced,
single-use permit bound to the exact job, profile and document versions, and
independent receipt reconciliation.

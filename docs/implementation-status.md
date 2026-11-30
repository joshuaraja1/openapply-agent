# Architecture implementation status

Updated: 2026-11-29. Scope: the fictional local demo specified in `autonomous-job-application-architecture.md`, followed by hosted product validation. This file records observed behavior, not an authorization to contact employers or real mailboxes.

## Repository audit and decisions

OpenApply is an existing TypeScript/Node 22 project with Playwright, a local SQLite state store, a local application state machine, hosted AWS DynamoDB/SQS/S3/Fargate components, Cloudflare front door, onboarding and billing code, and many fixture tests. The repository `AGENTS.md` requires private applicant data to stay out of Git and requires exact employer confirmation before reporting a submission. The ordinary checkout has unresolved merge conflicts and untracked files; this implementation uses an isolated worktree from `origin/main` to preserve it.

The architecture document's Temporal/PostgreSQL/Next.js/Docker Compose stack is a suggested default for a new repository. This existing product uses AWS durable services for the hosted path and SQLite for the local path. Replacing those components in one step would break working behavior. The first vertical slice therefore reuses TypeScript, Playwright, SQLite and the existing PDF tooling. Temporal, PostgreSQL, MinIO and a new dashboard are **not** implemented by this slice. Any production migration needs a separate design and evidence that it improves durability or operations over the existing AWS journal.

## Capability matrix

| Capability | Existing observation | Status against this specification |
| --- | --- | --- |
| Job discovery and deduplication | Official-source adapters, eligibility and queue code exist with tests. | Implemented code; current real-site coverage requires separate validation. |
| Applicant source of truth | Markdown profile templates, intake, hosted onboarding, and private cloud vault exist. | Partial. Full versioned, verified fact provenance and profile review flow remain to be demonstrated end to end. |
| Document tailoring | Jake LaTeX template, PDF checks, and hosted local renderer exist. | Partial. A generated document needs claim-level validation and actual fixture upload proof. |
| Browser control | Playwright and owned-browser code exist; cloud staging uses isolated Fargate Chromium. | Partial. Existing cloud real submission is disabled. |
| Durable application state | Local SQLite checkpoints and AWS queue/lease/submit-intent journal exist. | Partial. Local cross-process A/B recovery and session continuity must pass the new acceptance test. |
| Human intervention | Local handoff and hosted question review contracts exist. | Partial. Authenticated live hosted handoff and nonblocking A/B resume are not production-proven. |
| Email verification | Email-code parsing and OAuth clients exist. | Partial. Registered concurrent requests, dedupe and missed-event recovery need fixture proof; Gmail watch lifecycle is unverified. |
| Submission reconciliation | Exact-job claims and uncertainty handling exist. | Partial. Submit-response-loss and pre/post-click crash cases need a complete fixture proof. No live employer receipt was obtained. |
| Public autonomous service | Cloud staging components and synthetic scaling/crash drills exist. | Not ready. Real-site validation, monitored beta, security review, session handoff and capacity evidence remain. |

## Phase progress

- Phase 0: repository and instructions audited; isolated implementation worktree created. One-shot local demo has a documented start command. Docker Compose was built and run successfully with external networking disabled.
- Phase 1: **fixture working.** `npm run demo:local` uses a structured, verified fictional profile, rejects unknown/unverified fact IDs, renders a distinct job-bound PDF for A and B, uploads both through real Playwright to loopback multistep forms, and records exact-job fixture receipts. `npm run demo:interactive` exposes a loopback, Basic Auth protected status page, both PDF downloads, and manual challenge/resume action. These are not real employer applications or a production dashboard. Full profile import/review and semantic validation of rewritten claims are outside this slice.
- A review found that a fixture draft PDF could change after preparation. The adapter now checks its saved SHA-256 before the final click, and the simulated employer atomically checks the submitted hash against its stored draft. A browser test replaces the PDF after preparation and verifies that no Submit request is sent.
- Phase 2: **fixture working.** SQLite journal persists separate applications, intervention identity, lease epochs, account locks, one submit intent per application, unknown outcome, and exact-job receipt reconciliation. Cross-process tests restart the worker. Production still uses the existing AWS journal and needs integration validation.
- The local fixture journal also persists per-user pause and revocation. Pause prevents new claims and a not-yet-started Submit; resume is explicit. Revocation cancels queued, preparing, and waiting work. A fresh synchronous permission check runs immediately before the fixture browser's final click; an already-issued click remains visible until receipt reconciliation reports its actual outcome. This is an internal local-demo control, not a production API or authenticated end-user control.
- Phase 3: **local fixture working across worker process restarts.** A cross-process test parks A, completes B, then reconstructs A from its checkpoint. A separate browser-owner process retains A's real Chromium session while workers exit, grants exclusive simulated human control, fences stale tokens, and lets a later worker complete A. This does not prove the browser owner survives its own crash or that a hosted remote handoff is secure.
- Combined review tightened the fixture browser owner: its Submit permit now binds the journal's applicant and reviewed PDF digest, and it refuses a new preparation after the journal has entered `SUBMITTING`. A worker also cannot close the browser while a human handoff holds control.
- Phase 4: **fake provider and fixture email lifecycle working locally.** Registered concurrent verification requests, sender/recipient/context matching, one-time consumption, expiry, duplicate hint handling, missed-event polling, and persisted fake-mailbox reopening are tested. `demo:local` exercises two fictional concurrent requests through the encrypted fake provider without printing codes. The `fixture-email` application uses a browser-visible code field: the workflow registers a request before the fixture sends mail, parks in `WAITING_EMAIL`, releases its worker, then a restarted worker reconciles the fake mailbox, fills the form in Playwright, and submits with an exact fixture receipt. Gmail watch renewal, authenticated push parsing, bounded history recovery, and REST transport have deterministic tests; live Gmail OAuth, Pub/Sub delivery, hosted callback, and verification sink wiring remain unverified.
- Gmail sink event IDs now include a hash of tenant and mailbox scope so identical Gmail message IDs in two accounts cannot collide in a shared deduplication sink. The local submit attempt journal also preserves a confirmed result if a delayed browser error arrives after receipt reconciliation.
- Phases 5–6: real provider and production readiness remain unverified; hosted staging has real submission disabled.

## Acceptance evidence

On 2026-11-29 the following ran in the isolated integration worktree:

| Command | Result |
| --- | --- |
| `npm run demo:local` | Passed after recovery fixes. A parked, B submitted, A resumed after worker exit; each fixture Submit endpoint received exactly one request. Two exact-job fixture receipts were recorded. The separate fake mailbox check correlated two requests after service reopen. |
| `OPENAPPLY_BROWSER_E2E=1 npx vitest run test/local-demo-email.e2e.test.ts` | Passed locally. Two browser-visible fixture email applications entered `WAITING_EMAIL`, a third application submitted while they waited, and fresh worker processes correlated two persisted fake messages, filled each code in Playwright, then submitted each exact fixture job once. No real mailbox or employer was contacted. |
| `npx vitest run test/local-demo-email-retry.test.ts` | Passed locally. An expired email request parked for human retry; the new attempt used a fresh request ID and correlation tag. A racing worker claim fenced the stale expiry transition. |
| `OPENAPPLY_BROWSER_E2E=1 npx vitest run test/fixture-browser.e2e.test.ts test/local-demo-browser-restart.e2e.test.ts test/local-demo-workflow.test.ts test/demo-browser-session-manager.test.ts test/demo-managed-browser.e2e.test.ts test/verification-service.test.ts` | 20 passed across six files. |
| `OPENAPPLY_BROWSER_E2E=1 npx vitest run test/demo-interactive-dashboard.e2e.test.ts` | 1 passed. The test rejects unauthenticated access, uses the manual fixture challenge, and resumes A through the dashboard. |
| `npx vitest run test/demo-fictional-profile.test.ts` | 2 passed. Different fact IDs produce distinct job-bound PDFs; an unsupported or unverified accomplishment is rejected before upload. |
| `npx vitest run test/local-demo-workflow.test.ts test/local-demo-email.e2e.test.ts` | 10 passed, one browser-gated email test skipped. Includes durable pause before Submit, revocation before the final browser click, in-flight outcome preservation, and per-user requisition deduplication. |
| `OPENAPPLY_BROWSER_E2E=1 npx vitest run test/demo-browser-owner-rpc.e2e.test.ts` | Passed on the browser-owner branch. A's Chromium session survived worker exits while B completed; stale worker/human tokens were rejected. The combined branch is tested separately below. |
| `npx vitest run test/gmail-watch.test.ts` | Passed on the Gmail branch with deterministic fake transport and OIDC verifier; live Gmail and Pub/Sub were not contacted. |
| `npm run check` | Passed on the email plus revocation branch: typecheck, 1,460 standard tests, 36 Node preflight/sandbox tests, and build. The standard suite skipped 350 tests; browser-gated tests above were enabled separately. |
| Combined branch: `OPENAPPLY_BROWSER_E2E=1 npx vitest run test/demo-browser-owner-rpc.e2e.test.ts test/local-demo-email.e2e.test.ts test/local-demo-browser-restart.e2e.test.ts test/fixture-browser.e2e.test.ts test/local-demo-workflow.test.ts test/local-demo-email-retry.test.ts test/gmail-watch.test.ts` | Passed: 27 tests across seven files on Node 24. Includes the owner-side journal permit during a simulated revocation race. |
| Combined branch: expanded fictional acceptance suite in `.github/workflows/fictional-demo.yml` | Passed locally on Node 24 after review fixes: 44 tests across 11 files, including the interactive dashboard, managed browser, owner RPC, email lifecycle, and Gmail fakes. The GitHub-hosted CI run passed on the earlier combined head; it must rerun after these fixes. |
| Combined branch: `npm run check` | Passed on Node 24 after review fixes: typecheck, 1,473 standard tests, 36 Node preflight/sandbox tests, and build. The standard suite skipped 353 browser-gated or environment-specific tests. |
| `docker compose -f compose.demo.yaml config` | Passed syntax/configuration validation. |
| `docker compose -f compose.demo.yaml build` and `docker compose -f compose.demo.yaml run --rm fictional-demo` | Passed after starting Docker Desktop. The network-isolated container produced two exact-job fixture receipts and one Submit request per application; output was saved under ignored `demo-output/`. |

The Docker Desktop run was a one-time local container proof; no demo container remains, and Docker Desktop was stopped. A GitHub Actions workflow now runs the fictional browser suite and Compose build/run on a hosted runner for future pull requests. The final integration head passed its hosted CI run and was merged to `main`.

The existing non-root cloud browser image now has an opt-in `fictional-acceptance` diagnostic gated by both `OPENAPPLY_CLOUD_ACCEPTANCE_ONLY=1` and disabled real submission. A compiled Node 24 run of the same A/B fixture completed locally with one simulated Submit per application; the image-level GitHub Actions run with networking disabled passed on the final PR head, and all 31 checks passed before PR #437 merged. A separate Fargate diagnostic task definition and one-off 0→1→0 run script are prepared, but the task has **not** been deployed or run. It has no applicant-data task role and does not enable real employers.

The disabled private Greenhouse owner read client now puts the lease token in a SigV4-signed header instead of the URL query. The API rejects query tokens and duplicate or conflicting headers. Focused client and HTTP tests passed; the private read service remains undeployed and this does not establish real-site support.

The architecture document's remaining acceptance scenarios have not all been implemented in the local demo. In particular, authenticated remote HTTP/WebSocket handoff, browser-owner process crash recovery, malicious page egress under a real employer flow, production credential setup states, and cost/retention controls need separate end-to-end evidence. The owner RPC prevents workers from holding raw Playwright handles, but remains a single-owner loopback fixture service. Existing hosted components may cover portions but should not be counted as a pass without a joined test.

## Remaining production blockers

Complete the local acceptance matrix, integrate with the hosted journal and cloud browser tasks, prove authenticated session handoff/expiry, validate supported real employer forms with explicit user authorization, run an unattended monitored beta, measure costs and limits, and obtain an independent human security review. Production credentials may be needed for live Gmail and deployment checks, but they do not block the fictional local demo.

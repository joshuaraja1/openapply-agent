# Fictional local application demo

This demo uses only invented applicant data and a loopback-only simulated employer site. It does not contact an employer, a real mailbox, Stripe, AWS, or Cloudflare. The simulated challenge is completed by a test actor; the application adapter itself never solves it.

## Run

Requires Node 24 or a Node 22 release with `node:sqlite` support, npm, and a local Chromium installed for Playwright.

```bash
npm ci
npx playwright install chromium
npm run demo:local
```

The command saves a structured fictional profile, two different job-bound PDFs, and a SQLite workflow journal in the printed temporary directory. It starts a loopback fixture site, queues applications A and B, starts and exits separate browser worker processes, parks A at a simulated challenge, finishes B, performs an explicit fake-human action, starts a new worker, and finishes A. It exits with an error unless both exact-job receipts exist and each fixture Submit endpoint was called once. The fixture HTTP server shuts down at the end; its confirmation URLs in the journal identify fixture evidence and are not persistent live pages.

For a manual walkthrough with a local dashboard:

```bash
npm run demo:interactive
```

The terminal prints a loopback URL and a one-time Basic Auth password for user `demo`. Open the URL, inspect A waiting and B submitted, open the fixture challenge link, click its simulated human control, then return to the dashboard and click **Resume application A**. Refresh to see A's exact fixture receipt and download both fictional job-bound PDFs. Press Ctrl-C to stop. This dashboard is only a local fictional demonstration; it has no production sign-in, remote browser stream, or real applicant data.

To run the focused recovery and verification acceptance tests:

```bash
OPENAPPLY_BROWSER_E2E=1 npx vitest run test/fixture-browser.e2e.test.ts test/local-demo-browser-restart.e2e.test.ts test/local-demo-workflow.test.ts test/demo-browser-session-manager.test.ts test/demo-managed-browser.e2e.test.ts test/demo-interactive-dashboard.e2e.test.ts test/verification-service.test.ts
```

The fake mailbox tests use an encrypted state store and fictional messages. They cover two simultaneous requests, missed and duplicate event hints, one-time code consumption, expiry, ambiguous messages, and reopening provider state. The one-shot demo also correlates two fictional messages through that provider without printing codes. The separate `test/local-demo-email.e2e.test.ts` runs a simulated ATS code field: two applications park on separate email challenges, a third completes, and later workers reconcile and fill each code once. Live Gmail OAuth and Pub/Sub delivery are not part of the demo.

The local journal's `pauseUser`, `resumeUser`, and `revokeUser` methods have durable fixture tests. They are internal test controls, not an authenticated product API. A paused user has no new dispatch; a revoked user's unstarted applications are cancelled. If revocation races with a committed submit intent, the outcome stays visible for receipt reconciliation and must not be retried blindly. A missing or ambiguous fixture receipt remains `SUBMISSION_UNKNOWN` for manual investigation. The demo does not expose a production operator command to force it to success.

Stop `demo:interactive` with Ctrl-C. Its loopback fixture server and dashboard then exit. The printed temporary directory holds only fictional profile, PDFs, encrypted fake mailbox state, and the SQLite journal; delete that directory when no longer needed. The Docker Compose run is a one-shot acceptance test, not a service that needs to remain running on this Mac.

## Container definition

`compose.demo.yaml` packages the one-shot fictional demo. It gives the container no external network access. Output is stored under `demo-output/`, which Git ignores.

```bash
docker compose -f compose.demo.yaml build
docker compose -f compose.demo.yaml run --rm fictional-demo
```

The Compose definition was syntax checked and built and run on 2026-11-29 using Docker Desktop. The container produced two exact fixture receipts and one Submit request per application. The first build downloads a pinned Node base image, dependencies and Chromium.

For routine pull requests, `.github/workflows/fictional-demo.yml` runs the fictional browser recovery suite and the Compose container on a GitHub-hosted runner. Docker Desktop is not needed on a contributor's Mac to run those CI checks. The Mac run above was a one-time local validation, and Docker Desktop was stopped afterward.

## What this proves

The fixture demonstrates real Playwright field entry, PDF upload display, a multi-step review, a parked simulated challenge, another application completing, a new worker process resuming the parked application, a durable submit attempt, and exact-job receipt reconciliation after a lost response. The separate session-manager test proves owner-scoped control, a human handoff lock, stale-controller fencing, a parked-session cap, and TTL cleanup. The managed browser test uses real Chromium while the manager retains the session across a new adapter/controller.

It does not prove live ATS coverage, a hosted remote desktop handoff, the browser session manager surviving its own process restart, production mailbox authorization, a production authenticated dashboard, or public unattended reliability. The local manager's in-process fence does not protect against a caller retaining raw Playwright handles. Those remain release gates in `docs/implementation-status.md`.

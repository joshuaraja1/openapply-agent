# Voice control: first fixture slice

OpenApply is the workflow owner. Ren commit `4d5a833` is the reference for push-to-talk and spoken status; its `electron/openapply.ts` handoff runs a **local queue preparation** command and is not used as the hosted execution path. A customer should eventually speak to the installed OpenApply web app, which sends short audio to a cloud transcription endpoint and sends a typed command to a signed-in cloud API. AWS Fargate continues to own the browser task. No customer Docker or local Codex process is part of this design.

`src/voice/fixture-controller.ts` is a deliberately limited, runnable command boundary for fictional data. It persists a run ID, search preference changes, and safe action metadata in the same SQLite fixture journal as the browser demo. It accepts typed actions for status, fixture role listing, explanation, draft existence, search changes, skip, pause, resume and cancel. Its planner interface receives only run IDs, fixture job IDs, workflow stages and two search flags. It receives no applicant profile, résumé path, credentials, or browser state. Raw utterances are not stored. There is **no submit action**; employer submission remains governed by the existing workflow and its exact-job receipt policy.

Run the fixture checks with:

```sh
npm ci
npx vitest run test/fixture-voice-controller.test.ts test/local-demo-workflow.test.ts
```

The test opens a new controller after a simulated process restart. Application A remains in `WAITING_HUMAN`; B can be claimed independently after a spoken pause and resume. It also verifies that a command cannot skip another job seeker's application, a skipped role has no submission attempt, and cancellation survives restart. The existing `npm run demo:local` is the browser-and-PDF fixture acceptance, separate from this voice command test.

## Not yet implemented

- Live microphone capture, speech transcription, speech playback, and keyboard stop in the hosted app.
- An OpenAI model planner and function-call loop. The `VoicePlanner` port is currently exercised with a deterministic fake; no OpenAI request or key was used.
- Authenticated, tenant-scoped hosted command API and durable cloud conversation storage. The SQLite controller is only a fictional local test adapter.
- Hosted discovery/ranking and PDF operations behind the typed voice tools. The fixture can list and explain its test roles; it cannot produce a real job match or submit a real application.
- Browser-visible voice A/B acceptance and live real-site validation.

Before enabling any hosted voice command, bind each run to the verified job seeker, persist a client turn ID for retry safety, and ensure the tool result—not the model text—determines reported success. A pause stops new dispatch at a safe boundary; it cannot erase an already-started submit attempt, which must be reconciled. A human handoff requires its own verified completion event, even after a spoken resume.

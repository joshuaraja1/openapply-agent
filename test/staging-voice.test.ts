import { expect, it, vi } from "vitest";
 // @ts-expect-error Standalone Worker JavaScript module.

import { transcribeDispatchCommand } from "../cloud/staging-login/voice.mjs";

it("authenticates before spending inference and returns only a guarded command", async () => {
  const origin = "https://staging.example";
  const request = () => new Request(origin + "/api/voice/command", {
    method: "POST", body: new Uint8Array([1, 2, 3]),
    headers: { origin, authorization: "Bearer a.b.c", "content-type": "audio/webm" },
  });
  const run = vi.fn(async () => ({ text: "Pause the run.", vtt: "private transcript" }));
  const env = { VOICE_ENABLED: "true", DISPATCH_CONTROL_ENABLED: "true",
    AWS_API_ORIGIN: "https://api.example", AI: { run } };
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ paused: false, revision: null }));
  expect((await transcribeDispatchCommand(request(), env, {}, fetch)).status).toBe(401);
  expect(run).not.toHaveBeenCalled();
  const response = await transcribeDispatchCommand(request(), env, {}, fetch);
  expect(await response.json()).toEqual({ action: "pause", revision: null });
  expect(run).toHaveBeenCalledWith("@cf/openai/whisper-large-v3-turbo", { audio: "AQID", language: "en", vad_filter: true });
});

it("binds a spoken command to the selected run and its authenticated revision", async () => {
  const origin = "https://staging.example";
  const runId = "ba8c1891-6cc7-4920-9de7-29c2f8a89912";
  const revision = "66fa84d0-5bd6-41b0-a46c-34ecfba1186a";
  const send = () => new Request(origin + "/api/voice/command", {
    method: "POST", body: new Uint8Array([1, 2, 3]),
    headers: { origin, authorization: "Bearer a.b.c", "content-type": "audio/webm",
      "x-openapply-run": runId },
  });
  const readStatus = vi.fn(async (request: Request) => {
    expect(await request.json()).toEqual({ action: "status", runId });
    return Response.json({ paused: true, revision });
  });
  const env = { VOICE_ENABLED: "true", DISPATCH_CONTROL_ENABLED: "true",
    AI: { run: async () => ({ text: "Resume the run." }) } };
  expect((await transcribeDispatchCommand(send(), env, {}, readStatus)).status).toBe(400);
  expect(readStatus).not.toHaveBeenCalled();
  const response = await transcribeDispatchCommand(send(), { ...env, RUN_VOICE_ENABLED: "true" },
    {}, readStatus);
  expect(await response.json()).toEqual({ action: "resume", revision, runId });
});

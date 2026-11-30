import { expect, it, vi } from "vitest";
import { handleDispatchControl } from "../src/hosted/dispatch-control-http.js";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";

it("scopes dispatch changes to the verified subject and rejects stale or injected commands", async () => {
  const appOrigin = "https://app.example";
  const issuer = "https://login.example/pool";
  const apply = vi.fn(async () => undefined);
  const deps = { appOrigin, issuer, apply, verifySubject: async () => "fictional-subject" };
  const send = (body: object, origin = appOrigin) => handleDispatchControl(
    new Request(appOrigin + "/api/applications/dispatch-control", {
      method: "POST",
      headers: { origin, authorization: "Bearer a.b.c", "content-type": "application/json" },
      body: JSON.stringify(body),
    }), deps);
  expect((await send({ action: "pause", revision: null, candidateId: "other" })).status).toBe(400);
  expect((await send({ action: "pause", revision: null }, "https://elsewhere.example")).status).toBe(403);
  expect(apply).not.toHaveBeenCalled();
  expect((await send({ action: "resume", revision: null })).status).toBe(409);
  const runId = "c2dfafcc-a86d-410d-aaeb-f875d7e94ef5";
  expect((await send({ action: "pause", revision: null, runId })).status).toBe(409);
  expect(apply).toHaveBeenLastCalledWith(candidateIdForSubject(issuer, "fictional-subject"),
    { action: "pause", revision: null, runId });
  expect(apply).toHaveBeenCalledWith(candidateIdForSubject(issuer, "fictional-subject"),
    { action: "resume", revision: null });
});

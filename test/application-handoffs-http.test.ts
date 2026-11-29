import { describe, expect, it, vi } from "vitest";
import { handleApplicationHandoffsHttp } from "../src/hosted/application-handoffs-http.js";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";

const endpoint = "https://staging.example.com/api/applications/handoffs";
const issuer = "https://cognito.example.com/pool";
const runId = "9d24cb92-32e1-4e84-9420-ef436f42abf8";
const item = { runId, blockerCodes: ["unknown-required-field"],
  createdAt: "2026-11-26T20:00:00.000Z", title: "Engineer", company: "Example",
  officialUrl: "https://job-boards.greenhouse.io/example/jobs/123",
  job: { provider: "greenhouse", employerId: "example", requisitionId: "123" } };
const request = (url = endpoint, headers: Record<string, string> = {}) => new Request(url, {
  headers: { authorization: "Bearer a.b.c", origin: "https://staging.example.com", ...headers },
});
const ports = () => ({ appOrigin: "https://staging.example.com", issuer,
  verifySubject: vi.fn(async () => "subject-a"), list: vi.fn(async () => [item]) });

describe("authenticated application handoff summaries", () => {
  it("reads only the signed-in seeker's safe exact-job metadata", async () => {
    const deps = ports();
    const response = await handleApplicationHandoffsHttp(request(), deps);
    expect(response.status).toBe(200);
    expect(deps.list).toHaveBeenCalledWith(candidateIdForSubject(issuer, "subject-a"));
    const body = await response.json();
    expect(body).toEqual({ handoffs: [item] });
    expect(JSON.stringify(body)).not.toMatch(/cookie|artifact|answer|resume|password/i);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("rejects missing authentication, foreign origin, and query selection", async () => {
    const deps = ports();
    expect((await handleApplicationHandoffsHttp(request(endpoint,
      { authorization: "" }), deps)).status).toBe(401);
    expect((await handleApplicationHandoffsHttp(request(endpoint,
      { origin: "https://evil.example" }), deps)).status).toBe(403);
    expect((await handleApplicationHandoffsHttp(request(`${endpoint}?candidateId=other`), deps)).status).toBe(400);
    expect(deps.list).not.toHaveBeenCalled();
  });
  it("fails closed if storage returns private or unsafe fields", async () => {
    const deps = ports();
    deps.list.mockResolvedValueOnce([{ ...item, browserCookies: "secret" }] as never);
    const response = await handleApplicationHandoffsHttp(request(), deps);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("secret");
    deps.list.mockResolvedValueOnce([{ ...item, officialUrl: "http://example.com/" }] as never);
    expect((await handleApplicationHandoffsHttp(request(), deps)).status).toBe(503);
  });
});

import { describe, expect, it, vi } from "vitest";
import { handleApplicationBoardHttp } from "../src/hosted/application-board-http.js";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";

const issuer = "https://cognito.example.com/pool";
const endpoint = "https://staging.example.com/api/applications/board";
const runId = "9d24cb92-32e1-4e84-9420-ef436f42abf8";
const item = { runId, createdAt: "2026-11-26T20:00:00.000Z",
  state: "confirmed" as const, title: "Engineer", company: "Example",
  officialUrl: "https://job-boards.greenhouse.io/example/jobs/123" };
const deps = () => ({ appOrigin: "https://staging.example.com", issuer,
  verifySubject: vi.fn(async () => "subject-a"),
  list: vi.fn(async () => ({ applications: [item], nextCursor: null })) });
const request = (url = endpoint, headers: Record<string, string> = {}) => new Request(url, {
  headers: { origin: "https://staging.example.com", authorization: "Bearer a.b.c", ...headers },
});

describe("authenticated job seeker application board", () => {
  it("derives the tenant from the verified subject and returns only safe fields", async () => {
    const ports = deps();
    const response = await handleApplicationBoardHttp(request(), ports);
    expect(response.status).toBe(200);
    expect(ports.list).toHaveBeenCalledWith(candidateIdForSubject(issuer, "subject-a"), "subject-a", undefined);
    expect(await response.json()).toEqual({ applications: [item], nextCursor: null });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it("requires auth and same origin and rejects arbitrary tenant selectors", async () => {
    const ports = deps();
    expect((await handleApplicationBoardHttp(request(endpoint, { authorization: "" }), ports)).status).toBe(401);
    expect((await handleApplicationBoardHttp(request(endpoint,
      { origin: "https://evil.example" }), ports)).status).toBe(403);
    expect((await handleApplicationBoardHttp(request(`${endpoint}?candidateId=other`), ports)).status).toBe(400);
    expect((await handleApplicationBoardHttp(request(`${endpoint}?cursor=other`), ports)).status).toBe(400);
    expect(ports.list).not.toHaveBeenCalled();
  });
  it("rejects a storage leak or unsafe posting URL", async () => {
    const ports = deps();
    ports.list.mockResolvedValueOnce({ applications: [{ ...item, browserCookies: "secret" }], nextCursor: null } as never);
    expect((await handleApplicationBoardHttp(request(), ports)).status).toBe(503);
    ports.list.mockResolvedValueOnce({ applications: [{ ...item, officialUrl: "http://example.com" }], nextCursor: null } as never);
    expect((await handleApplicationBoardHttp(request(), ports)).status).toBe(503);
  });
});

import { describe, expect, it, vi } from "vitest";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";
import { handleSiteConnectionsHttp } from "../src/hosted/site-connections-http.js";

const origin = "https://staging.openapplyagent.xyz";
const issuer = "https://example.auth.us-east-1.amazoncognito.com/pool";
const auth = "Bearer a.b.c";
const candidate = candidateIdForSubject(issuer, "subject-1");

function ports() {
  return { list: vi.fn(async (_candidate: string) => ({ supportedSites: [
    { name: "Employer", host: "jobs.example.com" }], connections: [] })),
  beginConnect: vi.fn(async (_candidate: string, _host: string) => ({
    handoffPath: "/site-connect/00000000-0000-4000-8000-000000000001" })),
  consentToSave: vi.fn(async (_candidate: string, _handoff: string, _host: string) => "consented" as const),
  disconnect: vi.fn(async (_candidate: string, _host: string) => "pending" as const) };
}

describe("hosted site connection HTTP contract", () => {
  it("derives the tenant from verified auth and exposes only curated metadata", async () => {
    const service = ports();
    const response = await handleSiteConnectionsHttp(new Request(`${origin}/api/candidates/site-connections`, {
      headers: { authorization: auth, "sec-fetch-site": "same-origin", cookie: "private=1" },
    }), { appOrigin: origin, issuer, verifySubject: async () => "subject-1", ports: service });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ supportedSites: [
      { name: "Employer", host: "jobs.example.com" }], connections: [] });
    expect(service.list).toHaveBeenCalledWith(candidate);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects malformed auth, cross-origin requests, unsafe site hosts and foreign handoff paths", async () => {
    const service = ports();
    const deps = { appOrigin: origin, issuer, verifySubject: async () => "subject-1", ports: service };
    const connect = `${origin}/api/candidates/site-connections/connect`;
    const post = (siteHost: string, headers: Record<string, string> = {}) => new Request(connect, {
      method: "POST", headers: { authorization: auth, origin,
        "content-type": "application/json", ...headers }, body: JSON.stringify({ siteHost }),
    });
    expect((await handleSiteConnectionsHttp(post("jobs.example.com", {
      origin: "https://evil.example" }), deps)).status).toBe(403);
    expect((await handleSiteConnectionsHttp(post("jobs.example.com", {
      authorization: "Bearer wrong" }), deps)).status).toBe(401);
    expect((await handleSiteConnectionsHttp(post("127.0.0.1"), deps)).status).toBe(503);
    expect((await handleSiteConnectionsHttp(post("other.example.com"), deps)).status).toBe(503);
    expect(service.beginConnect).not.toHaveBeenCalled();
    service.beginConnect.mockResolvedValueOnce({ handoffPath: "https://evil.example/steal" });
    expect((await handleSiteConnectionsHttp(post("jobs.example.com"), deps)).status).toBe(503);
    expect((await handleSiteConnectionsHttp(new Request(`${connect}?siteHost=jobs.example.com`, {
      method: "POST", headers: { authorization: auth, origin,
        "content-type": "application/json" }, body: "{}",
    }), deps)).status).toBe(400);
    expect(service.beginConnect).toHaveBeenCalledTimes(1);
  });

  it("passes only exact site and tenant to disconnect, with pending kept visible", async () => {
    const service = ports();
    const response = await handleSiteConnectionsHttp(new Request(
      `${origin}/api/candidates/site-connections/disconnect`, { method: "POST",
      headers: { authorization: auth, origin, "content-type": "application/json" },
      body: JSON.stringify({ siteHost: "jobs.example.com" }),
    }), { appOrigin: origin, issuer, verifySubject: async () => "subject-1", ports: service });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ state: "pending" });
    expect(service.disconnect).toHaveBeenCalledWith(candidate, "jobs.example.com");
  });

  it("requires an authenticated explicit save decision and forwards no browser state", async () => {
    const service = ports();
    const url = `${origin}/api/candidates/site-connections/save`;
    const headers = { authorization: auth, origin, "content-type": "application/json" };
    const input = { siteHost: "jobs.example.com",
      handoffId: "00000000-0000-4000-8000-000000000001",
      acknowledgement: "Save this site session" };
    const deps = { appOrigin: origin, issuer, verifySubject: async () => "subject-1", ports: service };
    const response = await handleSiteConnectionsHttp(new Request(url, { method: "POST", headers,
      body: JSON.stringify(input) }), deps);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ state: "consented" });
    expect(service.consentToSave).toHaveBeenCalledWith(candidate, input.handoffId, input.siteHost);
    expect((await handleSiteConnectionsHttp(new Request(url, { method: "POST", headers,
      body: JSON.stringify({ ...input, browserState: { cookies: ["secret"] } }) }), deps)).status).toBe(503);
    expect(service.consentToSave).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it, vi } from "vitest";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";
import { verifiedOfficialLead } from "../src/cloud/official-lead-sync.js";
import { handleSavedJobsHttp } from "../src/hosted/saved-jobs.js";
import { handleJobDiscoveryHttp } from "../src/hosted/job-discovery.js";

const now = new Date("2026-11-27T12:00:00.000Z");
const issuer = "https://issuer.example";
const candidateId = candidateIdForSubject(issuer, "subject-a");
const lead = verifiedOfficialLead({ provider: "greenhouse", boardToken: "acme", company: "Acme" }, {
  provider: "greenhouse", id: "greenhouse:acme:123",
  applicationUrl: "https://job-boards.greenhouse.io/acme/jobs/123",
  title: "Software Engineer", company: "Acme", descriptionText: "Build software.",
  location: "Remote", department: null, employmentType: null, workplaceType: null,
  compensation: null, sourceUrl: "https://boards-api.greenhouse.io",
  sourcePublishedAt: null, sourceUpdatedAt: null,
}, now);
const profile = () => Buffer.from(JSON.stringify({ version: 1,
  provenance: "candidate-entered-and-reviewed", candidateId,
  targetRoles: ["Software Engineer"], locations: ["Remote"],
  consent: { reviewed: true, storage: true, automation: true } }));

function setup() {
  const store = { choose: vi.fn(async () => {}), dismissExisting: vi.fn(async () => false),
    list: vi.fn(async () => ({ jobs: [], nextCursor: null })) };
  const discovery = { loadReviewedProfile: vi.fn(async () => profile()),
    loadOfficialLeads: vi.fn(async () => [lead]) };
  const verifySubject = vi.fn(async () => "subject-a");
  const deps = { appOrigin: "https://staging.openapplyagent.xyz", issuer,
    verifySubject, discovery, store, now: () => now };
  const request = (path: string, method = "GET", body?: unknown, token = "a.b.c") =>
    new Request(`${deps.appOrigin}${path}`, { method,
      headers: { origin: deps.appOrigin, authorization: `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
  return { deps, store, discovery, verifySubject, request };
}

describe("signed-in saved jobs", () => {
  it("saves only a current profile-matched official lead under derived identity", async () => {
    const { deps, store, request } = setup();
    const response = await handleSavedJobsHttp(request("/api/jobs/choice", "POST",
      { leadId: lead.leadId, action: "save" }), deps);
    expect(response.status).toBe(200);
    expect(store.choose).toHaveBeenCalledWith(candidateId, "subject-a", lead, "save", now);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses caller-selected identity, unknown leads, bad token, and stale leads", async () => {
    const { deps, store, discovery, request, verifySubject } = setup();
    expect((await handleSavedJobsHttp(request("/api/jobs/choice", "POST",
      { leadId: lead.leadId, action: "save", candidateId: "other" }), deps)).status).toBe(400);
    expect((await handleSavedJobsHttp(request("/api/jobs/choice", "POST",
      { leadId: "00000000-0000-5000-8000-000000000001", action: "save" }), deps)).status).toBe(404);
    discovery.loadOfficialLeads.mockResolvedValueOnce([{ ...lead, expiresAt: 0 }]);
    expect((await handleSavedJobsHttp(request("/api/jobs/choice", "POST",
      { leadId: lead.leadId, action: "save" }), deps)).status).toBe(404);
    verifySubject.mockRejectedValueOnce(new Error("invalid"));
    expect((await handleSavedJobsHttp(request("/api/jobs/saved"), deps)).status).toBe(401);
    expect(store.choose).not.toHaveBeenCalled();
  });

  it("lets the signed-in owner remove an expired saved job without loading a profile", async () => {
    const { deps, store, discovery, request } = setup();
    store.dismissExisting.mockResolvedValueOnce(true);
    const result = await handleSavedJobsHttp(request("/api/jobs/choice", "POST",
      { leadId: lead.leadId, action: "dismiss" }), deps);
    expect(result.status).toBe(200);
    expect(store.dismissExisting).toHaveBeenCalledWith(candidateId, "subject-a", lead.leadId, now);
    expect(discovery.loadReviewedProfile).not.toHaveBeenCalled();
  });

  it("lists only by verified identity and rejects arbitrary cursors", async () => {
    const { deps, store, request } = setup();
    expect((await handleSavedJobsHttp(request("/api/jobs/saved"), deps)).status).toBe(200);
    expect(store.list).toHaveBeenCalledWith(candidateId, "subject-a", undefined, now);
    expect((await handleSavedJobsHttp(request("/api/jobs/saved?candidateId=other"), deps)).status).toBe(400);
    expect((await handleSavedJobsHttp(request("/api/jobs/saved?cursor=bad"), deps)).status).toBe(400);
  });

  it("keeps dismissed matches out of refreshed discovery pages for that signed-in account", async () => {
    const { deps, request } = setup();
    const result = await handleJobDiscoveryHttp(request("/api/jobs/matches?page=0"), {
      appOrigin: deps.appOrigin, issuer, verifySubject: deps.verifySubject,
      candidateIdForSubject, ports: deps.discovery, now: () => now,
      dismissedLeadIds: async (candidate, subject, ids) => {
        expect(candidate).toBe(candidateId);
        expect(subject).toBe("subject-a");
        expect(ids).toContain(lead.leadId);
        return new Set([lead.leadId]);
      },
    });
    expect(result.status).toBe(200);
    expect((await result.json()).jobs).toEqual([]);
  });
});

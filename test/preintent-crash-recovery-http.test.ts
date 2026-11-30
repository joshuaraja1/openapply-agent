import { describe, expect, it, vi } from "vitest";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { handlePreIntentCrashRecoveryHttp } from "../src/hosted/preintent-crash-recovery-http.js";
import { handleHttpApiEvent } from "../src/hosted/aws-lambda-adapter.js";

const issuer = "https://cognito.example.com/pool";
const subjectId = "fictional-job-seeker-a";
const candidateId = candidateIdForSubject(issuer, subjectId);
const crashedRunId = "00000000-0000-4000-8000-000000000001";
const newRunId = "00000000-0000-4000-8000-000000000002";
const profileArtifactId = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const job = { provider: "greenhouse", employerId: "fictional", requisitionId: "123" };
const now = new Date("2026-11-28T05:00:00.000Z");
const appOrigin = "https://app.example.com";
const path = "/api/applications/preintent-recovery";
const input = { crashedRunId, newRunId,
  acknowledgement: "Retry this exact job with my approved profile" };

function fixture() {
  const lead = { leadId, job, jobKey: officialJobKey(job),
    canonicalUrl: "https://boards.greenhouse.io/fictional/jobs/123",
    expiresAt: Math.floor(now.getTime() / 1000) + 900 };
  return {
    loadCrashedRun: vi.fn(async () => ({ candidateId, runId: crashedRunId,
      subjectId, leadId, profileArtifactId, job })),
    readSubmission: vi.fn(async () => ({ status: "not_started" })),
    verifyLiveLead: vi.fn(async () => lead),
    billing: { loadEntitlements: vi.fn(async () => [{ kind: "free-grant", subjectId,
      grantId: "fictional-beta", approvedBy: "fictional-admin",
      startsAt: "2026-11-25T00:00:00.000Z",
      endsAt: "2026-12-01T00:00:00.000Z", revokedAt: null }]) },
    loadProfile: vi.fn(async () => ({ candidateId, artifactId: profileArtifactId,
      subjectId, applicationProfileReady: true as const })),
    profileObjectExists: vi.fn(async () => true),
    createOrGet: vi.fn(async () => "created" as const),
  };
}

function request(body: unknown, origin = appOrigin, bearer = "Bearer a.b.c") {
  return new Request(`${appOrigin}${path}`, { method: "POST", headers: {
    origin, authorization: bearer, "content-type": "application/json",
  }, body: JSON.stringify(body) });
}

describe("hosted pre-intent crash recovery", () => {
  it("accepts a signed-in explicit recovery and creates a new exact-job run", async () => {
    const ports = fixture();
    const deps = { appOrigin, issuer, verifySubject: vi.fn(async () => subjectId),
      ports, now };
    const result = await handlePreIntentCrashRecoveryHttp(request(input), deps);
    expect(result.status).toBe(201);
    expect(await result.json()).toEqual({ runId: newRunId, candidateId,
      consentVersion: 1 });
    expect(ports.createOrGet).toHaveBeenCalledWith(
      expect.objectContaining({ runId: newRunId, candidateId,
        profileArtifactId, job }), expect.anything(), expect.any(Number),
      { crashedRunId, profileArtifactId });
  });

  it("never reaches the writer for another origin, missing auth, or malformed consent", async () => {
    const ports = fixture();
    const deps = { appOrigin, issuer, verifySubject: vi.fn(async () => subjectId),
      ports, now };
    expect((await handlePreIntentCrashRecoveryHttp(request(input, "https://evil.example"), deps)).status).toBe(403);
    expect((await handlePreIntentCrashRecoveryHttp(request(input, appOrigin, "Bearer wrong"), deps)).status).toBe(401);
    expect((await handlePreIntentCrashRecoveryHttp(request({ ...input,
      acknowledgement: "auto" }), deps)).status).toBe(400);
    expect(ports.createOrGet).not.toHaveBeenCalled();
  });

  it("refuses uncertain submission and cross-tenant old runs", async () => {
    const ports = fixture();
    const deps = { appOrigin, issuer, verifySubject: vi.fn(async () => subjectId),
      ports, now };
    ports.readSubmission.mockResolvedValueOnce({ status: "needs_reconciliation" });
    expect((await handlePreIntentCrashRecoveryHttp(request(input), deps)).status).toBe(403);
    ports.loadCrashedRun.mockResolvedValueOnce({ candidateId, runId: crashedRunId,
      subjectId: "other", leadId, profileArtifactId, job });
    expect((await handlePreIntentCrashRecoveryHttp(request(input), deps)).status).toBe(403);
    expect(ports.createOrGet).not.toHaveBeenCalled();
  });

  it("passes the route through API Gateway with same-origin preflight", async () => {
    const ports = fixture();
    const deps = { appOrigin, issuer, verifySubject: vi.fn(async () => subjectId),
      ports, now };
    const runtime = { handleRequest: (req: Request) => handlePreIntentCrashRecoveryHttp(req, deps),
      processReady: async () => ({ processed: 0, deferred: 0 }) };
    const preflight = await handleHttpApiEvent({ version: "2.0", rawPath: path,
      headers: { origin: appOrigin, "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type" },
      requestContext: { http: { method: "OPTIONS" } } }, runtime, appOrigin);
    expect(preflight.statusCode).toBe(204);
    const post = await handleHttpApiEvent({ version: "2.0", rawPath: path,
      headers: { origin: appOrigin, authorization: "Bearer a.b.c",
        "content-type": "application/json" }, body: JSON.stringify(input),
      requestContext: { http: { method: "POST" } } }, runtime, appOrigin);
    expect(post.statusCode).toBe(201);
    expect(JSON.parse(Buffer.from(post.body, "base64").toString())).toMatchObject({
      runId: newRunId, candidateId });
  });
});

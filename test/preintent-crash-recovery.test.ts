import { describe, expect, it, vi } from "vitest";
import { candidateIdForSubject, createTrustedApplicationRun }
  from "../src/cloud/hosted-run-creator.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { createPreIntentCrashRecovery }
  from "../src/cloud/preintent-crash-recovery.js";

const issuer = "https://cognito.example.com/pool";
const subjectId = "job-seeker-a";
const candidateId = candidateIdForSubject(issuer, subjectId);
const crashedRunId = "00000000-0000-4000-8000-000000000001";
const newRunId = "00000000-0000-4000-8000-000000000002";
const profileArtifactId = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const job = { provider: "greenhouse", employerId: "example", requisitionId: "123" };
const now = new Date("2026-11-28T05:00:00.000Z");
const input = { crashedRunId, newRunId,
  acknowledgement: "Retry this exact job with my approved profile" };

function fixture() {
  const lead = { leadId, job, jobKey: officialJobKey(job),
    canonicalUrl: "https://boards.greenhouse.io/example/jobs/123",
    expiresAt: Math.floor(now.getTime() / 1000) + 900 };
  return {
    loadCrashedRun: vi.fn(async () => ({ candidateId, runId: crashedRunId,
      subjectId, leadId, profileArtifactId, job })),
    readSubmission: vi.fn(async () => ({ status: "not_started" })),
    verifyLiveLead: vi.fn(async () => lead),
    billing: { loadEntitlements: vi.fn(async () => [{ kind: "free-grant", subjectId,
      grantId: "beta", approvedBy: "admin", startsAt: "2026-11-25T00:00:00.000Z",
      endsAt: "2026-12-01T00:00:00.000Z", revokedAt: null }]) },
    loadProfile: vi.fn(async () => ({ candidateId, artifactId: profileArtifactId,
      subjectId, applicationProfileReady: true as const })),
    profileObjectExists: vi.fn(async () => true),
    createOrGet: vi.fn(async () => "created" as const),
  };
}

describe("pre-intent crash recovery", () => {
  it("creates A's linked fresh-consent run while B can continue independently", async () => {
    const a = fixture();
    const bId = "00000000-0000-4000-8000-00000000000b";
    const bSubject = "job-seeker-b";
    const bCandidate = candidateIdForSubject(issuer, bSubject);
    const b = fixture();
    b.billing.loadEntitlements.mockResolvedValue([{ kind: "free-grant",
      subjectId: bSubject, grantId: "beta", approvedBy: "admin",
      startsAt: "2026-11-25T00:00:00.000Z",
      endsAt: "2026-12-01T00:00:00.000Z", revokedAt: null }]);
    b.loadProfile.mockResolvedValue({ candidateId: bCandidate,
      artifactId: profileArtifactId, subjectId: bSubject,
      applicationProfileReady: true });
    const [recovered, other] = await Promise.all([
      createPreIntentCrashRecovery(issuer, subjectId, input, a, now),
      createTrustedApplicationRun(issuer, bSubject, { runId: bId, leadId,
        profileArtifactId, consent: { granted: true, scope: "apply-one-job",
          policyVersion: "v1" } }, { billing: b.billing,
        loadLead: async () => b.verifyLiveLead(),
        loadProfile: b.loadProfile, profileObjectExists: b.profileObjectExists,
        createOrGet: b.createOrGet }, now),
    ]);
    expect(recovered.record).toMatchObject({ runId: newRunId, candidateId,
      profileArtifactId, job });
    expect(a.createOrGet).toHaveBeenCalledWith(expect.objectContaining({ runId: newRunId }),
      expect.anything(), expect.any(Number), { crashedRunId, profileArtifactId });
    expect(other.record.runId).toBe(bId);
    expect(other.record.candidateId).toBe(bCandidate);
    expect(b.createOrGet).toHaveBeenCalledOnce();
  });

  it("rejects an old intent, changed job, other subject, or missing acknowledgement", async () => {
    const scenarios: Array<(ports: ReturnType<typeof fixture>) => void> = [
      ports => { ports.readSubmission.mockResolvedValue({ status: "needs_reconciliation" }); },
      ports => { ports.loadCrashedRun.mockResolvedValue({ candidateId,
        runId: crashedRunId, subjectId: "other", leadId, profileArtifactId, job }); },
      ports => { ports.verifyLiveLead.mockResolvedValue({ leadId,
        job: { ...job, requisitionId: "999" },
        jobKey: officialJobKey({ ...job, requisitionId: "999" }),
        canonicalUrl: "https://boards.greenhouse.io/example/jobs/999",
        expiresAt: Math.floor(now.getTime() / 1000) + 900 }); },
    ];
    for (const change of scenarios) {
      const ports = fixture();
      change(ports);
      await expect(createPreIntentCrashRecovery(issuer, subjectId, input, ports, now))
        .rejects.toThrow();
      expect(ports.createOrGet).not.toHaveBeenCalled();
    }
    await expect(createPreIntentCrashRecovery(issuer, subjectId,
      { ...input, acknowledgement: "auto" }, fixture(), now)).rejects.toThrow();
  });
});

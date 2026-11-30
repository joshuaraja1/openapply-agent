import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { verifiedOfficialLead } from "../src/cloud/official-lead-sync.js";
import { runCloudPreSubmitPreview, type CloudPreviewPorts } from "../src/cloud/cloud-preview-runtime.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const lead = verifiedOfficialLead({ provider: "greenhouse", boardToken: "acme", company: "Acme" }, {
  id: "greenhouse:acme:123456", provider: "greenhouse", company: "Acme",
  title: "Software Engineer", descriptionText: "Python services",
  applicationUrl: "https://boards.greenhouse.io/acme/jobs/123456",
  sourceUrl: "https://boards-api.greenhouse.io/v1/boards/acme/jobs",
  location: null, department: null, employmentType: null, workplaceType: null,
  compensation: null, sourcePublishedAt: null, sourceUpdatedAt: null,
}, new Date());
const scope = { candidateId, runId };
const entitlement = { kind: "free-grant", subjectId: "subject-1", grantId: "test",
  approvedBy: "staging", startsAt: "2020-01-01T00:00:00Z",
  endsAt: "2099-01-01T00:00:00Z", revokedAt: null };

function ports(profilePath: string): CloudPreviewPorts & { cleanup: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>; binding: ReturnType<typeof vi.fn>;
  outcome: ReturnType<typeof vi.fn> } {
  const cleanup = vi.fn(async () => {});
  const release = vi.fn(async () => {});
  const binding = vi.fn(async () => ({ profileArtifactId: "artifact-id", lead }));
  const outcome = vi.fn(async () => {});
  return {
    dispatch: { read: async () => ({ state: "launched", body: JSON.stringify({
      version: 1, candidateId, runId, kind: "apply", scheduledAt: new Date().toISOString(),
    }) }) },
    runRecords: { loadIdentity: async () => ({ subjectId: "subject-1", job }) },
    authorization: { ownsRun: async () => true, hasCurrentConsent: async () => true },
    billing: { loadEntitlements: async () => [entitlement] },
    journal: { acquireLease: async () => "lease-id", renewLease: async () => true,
      releaseLease: release,
      readSubmission: async () => ({ status: "not_started" }) },
    preview: { loadBinding: binding, recordOutcome: outcome },
    vault: { restoreToPrivateTemp: async () => ({ path: profilePath, cleanup }) },
    cleanup, release, binding, outcome,
  };
}

describe("cloud employer-form preview task", () => {
  it("binds one launched run, restores its reviewed profile, and releases every lease", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-cloud-preview-test-"));
    const path = join(root, "profile.json");
    await writeFile(path, '{"test":true}');
    try {
      const p = ports(path);
      const preview = vi.fn(async input => {
        expect(input.candidateId).toBe(candidateId);
        expect(officialJobKey(input.runJob)).toBe(officialJobKey(job));
        expect(input.lead.canonicalUrl).toBe(lead.canonicalUrl);
        expect(new TextDecoder().decode(input.profileBytes)).toBe('{"test":true}');
        return { status: "ready-for-review" as const, blockers: [], job,
          resumeSha256: "a".repeat(64), uploaded: true };
      });
      const result = await runCloudPreSubmitPreview(scope, { work: root,
        browser: join(root, "browser") }, p, preview);
      expect(result.status).toBe("ready-for-review");
      expect(preview).toHaveBeenCalledOnce();
      expect(p.binding).toHaveBeenCalledOnce();
      expect(p.outcome).toHaveBeenCalledWith("lease-id", job,
        { status: "ready-for-review", blockerCount: 0, resumeSha256: "a".repeat(64), uploaded: true });
      expect(p.cleanup).toHaveBeenCalledOnce();
      expect(p.release).toHaveBeenCalledOnce();
      expect(await readFile(path, "utf8")).toBe('{"test":true}');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("saves a blocked browser checkpoint under the live run lease before cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-preview-handoff-"));
    try {
      const path = join(root, "profile.json");
      await writeFile(path, "{}");
      const p = ports(path);
      const persist = vi.fn(async () => {
        expect(p.release).not.toHaveBeenCalled();
        expect(p.cleanup).not.toHaveBeenCalled();
      });
      p.saveHandoff = persist;
      const snapshot = { formUrl: lead.canonicalUrl, browserState: { cookies: [], origins: [] },
        resumeSha256: "b".repeat(64) };
      const result = await runCloudPreSubmitPreview(scope,
        { work: root, browser: join(root, "browser") }, p, async (_input, _paused, save) => {
          await save!(snapshot);
          return { status: "needs-human", blockers: ["Unknown field"], job,
            resumeSha256: snapshot.resumeSha256, uploaded: true };
        });
      expect(result.status).toBe("needs-human");
      expect(persist).toHaveBeenCalledWith("lease-id", expect.objectContaining({
        ...scope, ...snapshot, job, blockerCodes: ["form-needs-review"],
      }));
      expect(p.outcome).not.toHaveBeenCalled();
      expect(p.release).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("closes a paused in-flight preview without recording completion", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-preview-pause-"));
    try {
      const path = join(root, "profile.json");
      await writeFile(path, "{}");
      const p = ports(path);
      let paused = false;
      p.preview.isPaused = async () => paused;
      const close = vi.fn();
      const result = await runCloudPreSubmitPreview(scope,
        { work: root, browser: join(root, "browser") }, p, async (_input, checkPaused) => {
          try {
            paused = true;
            await checkPaused();
            throw new Error("Preview continued after pause");
          } finally { close(); }
        });
      expect(result).toEqual({ status: "paused" });
      expect(close).toHaveBeenCalledOnce();
      expect(p.outcome).not.toHaveBeenCalled();
      expect(p.cleanup).toHaveBeenCalledOnce();
      expect(p.release).toHaveBeenCalledWith(candidateId, "lease-id");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("passes the saved step to the replacement preview only after acquiring its lease", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-preview-restore-"));
    try {
      const path = join(root, "profile.json");
      await writeFile(path, "{}");
      const p = ports(path);
      const checkpoint = { version: 1 as const, candidateId,
        runId: "00000000-0000-4000-8000-000000000009", job,
        formUrl: `${lead.canonicalUrl}/apply`, resumeSha256: "f".repeat(64),
        capturedAt: new Date().toISOString(), blockerCodes: ["form-needs-review"],
        browserState: { cookies: [], origins: [] } };
      const load = vi.fn(async () => checkpoint);
      p.loadHandoff = load;
      const result = await runCloudPreSubmitPreview(scope,
        { work: root, browser: join(root, "browser") }, p, async input => {
          expect(input.checkpoint).toEqual(checkpoint);
          expect(input.runJob).toEqual(job);
          return { status: "ready-for-review", blockers: [], job,
            resumeSha256: "a".repeat(64), uploaded: true };
        });
      expect(load).toHaveBeenCalledWith("lease-id", job, lead);
      expect(result.status).toBe("ready-for-review");
      expect(p.release).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rechecks submit intent after reading a replacement task checkpoint", async () => {
    const p = ports("/no/profile");
    let loaded = false;
    p.journal.readSubmission = async () => ({
      status: loaded ? "needs_reconciliation" : "not_started",
    });
    p.loadHandoff = async () => {
      loaded = true;
      return { version: 1, candidateId, runId: "00000000-0000-4000-8000-000000000009",
        job, formUrl: lead.canonicalUrl, resumeSha256: "b".repeat(64),
        browserState: { cookies: [], origins: [] }, capturedAt: new Date().toISOString(),
        blockerCodes: ["form-needs-review"] };
    };
    const preview = vi.fn();
    await expect(runCloudPreSubmitPreview(scope, { work: "/tmp", browser: "/tmp/browser" },
      p, preview)).rejects.toThrow("checkpoint is no longer eligible");
    expect(preview).not.toHaveBeenCalled();
    expect(p.release).toHaveBeenCalledOnce();
  });

  it("refuses a prior submit intent before acquiring a lease or reading artifacts", async () => {
    const p = ports("/no/profile");
    const acquire = vi.fn(async () => "lease-id");
    p.journal.acquireLease = acquire;
    p.journal.readSubmission = async () => ({ status: "needs_reconciliation" });
    const preview = vi.fn();
    await expect(runCloudPreSubmitPreview(scope, { work: "/tmp", browser: "/tmp/browser" },
      p, preview)).rejects.toThrow("submission intent");
    expect(acquire).not.toHaveBeenCalled();
    expect(p.binding).not.toHaveBeenCalled();
    expect(p.outcome).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
  });

  it("refuses wrong-run dispatch and revoked consent before touching a profile", async () => {
    const p = ports("/no/profile");
    p.dispatch.read = async () => ({ state: "launched", body: JSON.stringify({
      version: 1, candidateId, runId: "00000000-0000-4000-8000-000000000009",
      kind: "apply", scheduledAt: new Date().toISOString(),
    }) });
    await expect(runCloudPreSubmitPreview(scope, { work: "/tmp", browser: "/tmp/browser" },
      p, vi.fn())).rejects.toThrow("dispatch");
    expect(p.binding).not.toHaveBeenCalled();
    expect(p.outcome).not.toHaveBeenCalled();
    p.dispatch = ports("/no/profile").dispatch;
    p.authorization.hasCurrentConsent = async () => false;
    await expect(runCloudPreSubmitPreview(scope, { work: "/tmp", browser: "/tmp/browser" },
      p, vi.fn())).rejects.toThrow("not authorized");
    expect(p.binding).not.toHaveBeenCalled();
    expect(p.outcome).not.toHaveBeenCalled();
  });

  it("cleans restored state and lease when the browser preview fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-cloud-preview-test-"));
    const path = join(root, "profile.json");
    await writeFile(path, '{"test":true}');
    try {
      const p = ports(path);
      await expect(runCloudPreSubmitPreview(scope, { work: root,
        browser: join(root, "browser") }, p, async () => {
        throw new Error("Browser failed");
      })).rejects.toThrow("Browser failed");
      expect(p.cleanup).toHaveBeenCalledOnce();
      expect(p.outcome).not.toHaveBeenCalled();
      expect(p.release).toHaveBeenCalledOnce();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

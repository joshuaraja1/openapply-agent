import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, PDFString, StandardFonts } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";

const pdfFsFaults = vi.hoisted(() => ({ close: false, remove: false, capture: false,
  readBuffer: null as Buffer | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (!pdfFsFaults.capture) return handle;
      const read = handle.read.bind(handle);
      handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
        if (Buffer.isBuffer(readArgs[0]) && readArgs[0].byteLength > 100) {
          pdfFsFaults.readBuffer = readArgs[0];
        }
        return read(...readArgs);
      }) as typeof handle.read;
      if (pdfFsFaults.close) {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); throw new Error("injected PDF close failure"); };
      }
      return handle;
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (pdfFsFaults.remove && String(args[0]).includes("trusted-job-pdf-")) {
        pdfFsFaults.remove = false;
        throw new Error("injected work removal failure");
      }
      return actual.rm(...args);
    },
  };
});
import { candidateProfileSchema } from "../src/candidate/schema.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import type { FactBackedRun } from "../src/cloud/fact-backed-form-manifest.js";
import { verifiedOfficialLead } from "../src/cloud/official-lead-sync.js";
import { renderTrustedJobPdf, type TrustedJobPdfPorts }
  from "../src/cloud/trusted-job-pdf-source.js";
import { verifyResumePdf } from "../src/resume/verify-pdf.js";

const candidateId = "ec5a592a-a5ea-409f-b21b-0064558c72bb";
const runId = "00000000-0000-4000-8000-000000000002";
const profileArtifactId = "00000000-0000-4000-8000-000000000003";
const job = { provider: "greenhouse" as const, employerId: "acme", requisitionId: "123456" };
const url = "https://boards.greenhouse.io/acme/jobs/123456";
const now = new Date("2026-11-27T12:01:00Z");
const candidate = candidateProfileSchema.parse({
  version: 1,
  identity: { fullName: "Test Candidate", location: "Dallas, TX",
    email: "test@example.invalid", phone: "555-0100" },
  authorization: { countries: ["United States"], sponsorshipRequiredNowOrFuture: false },
  skills: { general: ["Python"] }, education: [], projects: [],
  experience: [{ employer: "Example Lab", title: "Engineer", employmentType: "Full-time",
    start: "2024", end: "Present", claims: [{ id: "claim-1", claim: "Built Python services",
      skills: ["Python"], metrics: [], evidence: [{ source: "candidate-reviewed-intake",
        uri: "urn:openapply:onboarding:test#experience-1" }], status: "user-confirmed",
      allowedUses: ["matching", "resume", "application"] }] }], quarantinedClaims: [],
});
const profile = () => Buffer.from(JSON.stringify({ version: 1,
  provenance: "candidate-entered-and-reviewed", candidateId, applicationProfile: candidate }));
const lead = verifiedOfficialLead({ provider: "greenhouse", boardToken: "acme", company: "Acme" }, {
  id: "greenhouse:acme:123456", provider: "greenhouse", company: "Acme",
  title: "Backend Engineer", descriptionText: "Python services", applicationUrl: url,
  sourceUrl: url, location: null, department: null, employmentType: null,
  workplaceType: null, compensation: null, sourcePublishedAt: null, sourceUpdatedAt: null,
}, new Date("2026-11-27T12:00:00Z"));
const run: FactBackedRun = { candidateId, runId, subjectId: "job-seeker-1", profileArtifactId,
  leaseToken: "00000000-0000-4000-8000-000000000004", consentVersion: 1,
  leadId: lead.leadId, receiptArtifactId: "00000000-0000-4000-8000-000000000005",
  job, postUrl: `${url}/apply` };

async function fixturePdf(sourceToken: string, path: string): Promise<void> {
  const pdf = await PDFDocument.create();
  pdf.setSubject(`OpenApply:${sourceToken}`);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([612, 792]);
  page.drawText("Test Candidate", { x: 40, y: 740, font, size: 16 });
  page.drawText("Backend Engineer", { x: 40, y: 710, font, size: 11 });
  page.drawText("Acme", { x: 40, y: 690, font, size: 11 });
  page.drawText("Built Python services", { x: 40, y: 665, font, size: 11 });
  const annotation = pdf.context.obj({ Type: "Annot", Subtype: "Link", Rect: [40, 730, 170, 748],
    Border: [0, 0, 0], A: { Type: "Action", S: "URI",
      URI: PDFString.of("mailto:test@example.invalid") } });
  page.node.addAnnot(pdf.context.register(annotation));
  await writeFile(path, await pdf.save(), { flag: "wx", mode: 0o600 });
}

function ports(): { value: TrustedJobPdfPorts; profileBytes: Buffer } {
  const profileBytes = profile();
  const value: TrustedJobPdfPorts = {
    loadCurrentRun: vi.fn(async () => run),
    loadOfficialLead: vi.fn(async () => lead),
    readApprovedProfile: vi.fn(async () => profileBytes),
    renderResume: vi.fn(async (source, discovered, person, directory) => {
      const path = join(directory, "resume.pdf");
      await fixturePdf(source.renderToken, path);
      return verifyResumePdf(path, discovered, person, source);
    }),
  };
  return { value, profileBytes };
}

describe("trusted job PDF source", () => {
  it("zeros plaintext PDF bytes if closing the read handle fails", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      const render = p.value.renderResume!;
      p.value.renderResume = async (...args) => {
        const result = await render(...args);
        pdfFsFaults.capture = true;
        pdfFsFaults.close = true;
        return result;
      };
      await expect(renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow("injected PDF close failure");
      expect(pdfFsFaults.readBuffer).not.toBeNull();
      expect(pdfFsFaults.readBuffer!.every(byte => byte === 0)).toBe(true);
    } finally {
      pdfFsFaults.close = false;
      pdfFsFaults.capture = false;
      pdfFsFaults.readBuffer = null;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("zeros plaintext PDF bytes if work removal fails after verification", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      const render = p.value.renderResume!;
      p.value.renderResume = async (...args) => {
        const result = await render(...args);
        pdfFsFaults.capture = true;
        pdfFsFaults.remove = true;
        return result;
      };
      await expect(renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow("injected work removal failure");
      expect(pdfFsFaults.readBuffer).not.toBeNull();
      expect(pdfFsFaults.readBuffer!.every(byte => byte === 0)).toBe(true);
    } finally {
      pdfFsFaults.remove = false;
      pdfFsFaults.capture = false;
      pdfFsFaults.readBuffer = null;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns only the verified exact-job PDF and clears approved profile bytes", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      const result = await renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      });
      expect(result).toMatchObject({ candidateId, runId, jobKey: officialJobKey(job),
        leadId: lead.leadId, profileArtifactId, filename: "resume.pdf" });
      expect(createHash("sha256").update(result.bytes).digest("hex")).toBe(result.sha256);
      expect(Buffer.from(result.bytes.subarray(0, 5)).toString("ascii")).toBe("%PDF-");
      expect(p.profileBytes.every(byte => byte === 0)).toBe(true);
      result.bytes.fill(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a changed current run before rendering", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      p.value.loadCurrentRun = vi.fn(async () => ({ ...run, leaseToken: crypto.randomUUID() }));
      await expect(renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow("run changed");
      expect(p.value.renderResume).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a lead reader that returns another lead for the same job", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      p.value.loadOfficialLead = vi.fn(async () => ({ ...lead,
        leadId: "00000000-0000-4000-8000-000000000099",
        pk: "LEAD#00000000-0000-4000-8000-000000000099" }));
      await expect(renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow("official lead is unavailable");
      expect(p.value.renderResume).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a changed official lead after the render", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      let reads = 0;
      p.value.loadOfficialLead = vi.fn(async () => ++reads === 1 ? lead
        : { ...lead, provenance: { ...lead.provenance, title: "Different role" } });
      await expect(renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow("run or lead changed");
      expect(p.profileBytes.every(byte => byte === 0)).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects mutation of an aliased run while rendering", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      const aliased: FactBackedRun = { ...run, job: { ...run.job } };
      p.value.loadCurrentRun = vi.fn(async () => aliased);
      const render = p.value.renderResume!;
      p.value.renderResume = async (...args) => {
        const result = await render(...args);
        aliased.job.requisitionId = "654321";
        return result;
      };
      await expect(renderTrustedJobPdf(aliased, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow("run or lead changed");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a path swapped for a symlink after PDF verification", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      const render = p.value.renderResume!;
      p.value.renderResume = async (...args) => {
        const result = await render(...args);
        const outside = join(root, "outside.pdf");
        await writeFile(outside, await readFile(result.path));
        await rm(result.path);
        await symlink(outside, result.path);
        return result;
      };
      await expect(renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a changed PDF digest after verification", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "openapply-trusted-pdf-test-")));
    try {
      const p = ports();
      const render = p.value.renderResume!;
      p.value.renderResume = async (...args) => {
        const result = await render(...args);
        const bytes = await readFile(result.path);
        bytes[100] = bytes[100]! ^ 1;
        await writeFile(result.path, bytes);
        return result;
      };
      await expect(renderTrustedJobPdf(run, p.value, {
        privateRoot: root, tectonicBinary: "/unused/tectonic", tectonicCache: "/unused/cache",
        now: () => now,
      })).rejects.toThrow("changed after verification");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

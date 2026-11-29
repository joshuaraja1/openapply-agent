import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fictionalProfile, renderFictionalResume } from "../src/demo/fictional-profile.js";

describe("fictional document pipeline", () => {
  it("renders distinct job-bound PDFs from verified facts", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-profile-"));
    try {
      const aPath = join(root, "a.pdf"); const bPath = join(root, "b.pdf");
      const a = await renderFictionalResume(fictionalProfile, "fixture-a", ["course-project"], aPath);
      const b = await renderFictionalResume(fictionalProfile, "fixture-b", ["web-form"], bPath);
      expect(a.sha256).not.toBe(b.sha256);
      expect((await readFile(aPath)).subarray(0, 5).toString()).toBe("%PDF-");
      expect((await readFile(bPath)).subarray(0, 5).toString()).toBe("%PDF-");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects an unsupported or unverified accomplishment before upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-profile-"));
    try {
      await expect(renderFictionalResume(fictionalProfile, "fixture-a", ["invented-metric"],
        join(root, "bad.pdf"))).rejects.toThrow("Unsupported");
      await expect(renderFictionalResume({ ...fictionalProfile, facts: [
        { id: "unverified", statement: "Won a fictional prize", source: "unreviewed extraction", verified: false },
      ] }, "fixture-a", ["unverified"], join(root, "bad.pdf"))).rejects.toThrow("Unsupported");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

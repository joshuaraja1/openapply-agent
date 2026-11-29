import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OWNER_PROCESS_LIMIT_MS, runBoundedOwnerChild }
  from "../src/cloud/owner-runtime-watchdog.js";

describe("synthetic owner runtime deadline", () => {
  it("rejects a deadline that could outlive the receipt reservation", async () => {
    await expect(runBoundedOwnerChild("unused", OWNER_PROCESS_LIMIT_MS + 1))
      .rejects.toThrow("exceeds the receipt hold budget");
  });

  it("returns a completed child exit code", async () => {
    const root = await mkdtemp(join(tmpdir(), "owner-watchdog-"));
    try {
      const entry = join(root, "exit.mjs");
      await writeFile(entry, "process.exit(7);\n");
      expect(await runBoundedOwnerChild(entry, 5_000)).toBe(7);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("kills a hung child and returns timeout before the cleanup allowance", async () => {
    const root = await mkdtemp(join(tmpdir(), "owner-watchdog-"));
    try {
      const entry = join(root, "hang.mjs");
      await writeFile(entry, "setInterval(() => {}, 10_000);\n");
      const started = Date.now();
      expect(await runBoundedOwnerChild(entry, 200)).toBe(124);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

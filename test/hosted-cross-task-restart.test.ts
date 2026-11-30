import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const child = fileURLToPath(new URL("./fixtures/hosted-restart-child.ts", import.meta.url));

/** Each phase is a new Node process. The fake DynamoDB/S3 ports share only
 * the fixture state file, as separate Fargate tasks would share cloud stores. */
describe("hosted A/B cross-task restart fixture", () => {
  it("parks A, completes B, then creates a fenced reviewed run for A after task exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-cross-task-"));
    const stateFile = join(root, "fake-aws-state.json");
    const run = async (action: string) => (await exec(process.execPath,
      ["--import", "tsx", child, stateFile, action], { cwd: process.cwd(),
        timeout: 30_000 })).stdout.trim();
    try {
      expect(await run("init")).toBe("initialized");
      expect(await run("pause-a")).toBe("needs_human");
      expect(await run("complete-b")).toBe("confirmed");
      // A's original task and lease are gone. Old redelivery cannot click.
      expect(await run("stale-a")).toBe("needs_human");
      expect(await run("stale-lease")).toBe("fenced");
      expect(await run("review-a")).toBe("reviewed");
      expect(await run("resume-a")).toBe("confirmed");
      expect(await run("resume-a")).toBe("needs_reconciliation");
      const state = JSON.parse(await readFile(stateFile, "utf8")) as {
        clicks: Record<string, number>;
        events: string[];
        journal: Record<string, { status: string; runId: string }>;
        handoffs: Record<string, unknown>;
      };
      expect(Object.values(state.clicks).sort()).toEqual([1, 1]);
      expect(Object.values(state.journal).map(row => row.status).sort())
        .toEqual(["confirmed", "confirmed"]);
      expect(Object.keys(state.handoffs)).toHaveLength(1);
      expect(state.events.filter(event => event.startsWith("handoff:"))).toHaveLength(1);
      const clicks = state.events.filter(event => event.startsWith("click:"));
      expect(clicks).toHaveLength(2);
      expect(clicks[0]).toContain("00000000-0000-4000-8000-000000000003");
      expect(clicks[1]).toContain("00000000-0000-4000-8000-000000000002");
      expect(clicks.join(" ")).not.toContain("00000000-0000-4000-8000-000000000001");
      expect(state.events.findIndex(event => event.startsWith("handoff:")))
        .toBeLessThan(state.events.findIndex(event => event.startsWith("click:")));
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 90_000);
});

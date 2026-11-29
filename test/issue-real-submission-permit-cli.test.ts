import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile, symlink, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePermitArgs, validatePermitDeployment }
  from "../src/cloud/issue-real-submission-permit-cli.js";

const task = "arn:aws:ecs:us-east-1:205064803661:task-definition/openapply-staging-reviewed-greenhouse:4";
const reviewer = "arn:aws:sts::205064803661:assumed-role/OpenApplyReviewer/josh";
const stack = (values: Record<string, string>) => ({ StackStatus: "UPDATE_COMPLETE",
  Parameters: Object.entries(values).map(([ParameterKey, ParameterValue]) => ({
    ParameterKey, ParameterValue,
  })) });
const launcher = stack({ EnableReviewedGreenhouseRuns: "true",
  EcsReviewedGreenhouseTaskDefinitionArn: task, ReviewedOperatorIds: reviewer });
const broker = stack({ EcsReviewedGreenhouseTaskDefinitionArn: task,
  ReviewedOperatorIds: reviewer });

describe("controlled staging permit deployment preflight", () => {
  it("requires the same immutable task and current reviewer on launcher and broker", () => {
    expect(() => validatePermitDeployment(launcher, broker, reviewer, task)).not.toThrow();
    expect(() => validatePermitDeployment(stack({ ...Object.fromEntries(
      launcher.Parameters.map(item => [item.ParameterKey, item.ParameterValue])),
    EnableReviewedGreenhouseRuns: "false" }), broker, reviewer, task)).toThrow("not enabled");
    expect(() => validatePermitDeployment(launcher, broker,
      "arn:aws:iam::205064803661:user/other", task)).toThrow("not the configured reviewer");
    expect(() => validatePermitDeployment(launcher,
      stack({ EcsReviewedGreenhouseTaskDefinitionArn: task.replace(":4", ":5"),
        ReviewedOperatorIds: reviewer }), reviewer, task)).toThrow("not enabled");
  });

  it("accepts only a private regular review file and explicit commit flag", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-permit-test-"));
    try {
      const path = join(root, "review.json");
      const payload = { candidateId: "19c886c7-3d13-4a16-92fa-7c84d862a9de",
        runId: "9d24cb92-32e1-4e84-9420-ef436f42abf8",
        reviewedPostingUrl: "https://job-boards.greenhouse.io/example/jobs/123",
        reviewedConsentVersion: 1, reviewedTaskArn: task };
      await writeFile(path, JSON.stringify(payload), { mode: 0o600 });
      expect((await parsePermitArgs(["--input-file", path])).commit).toBe(false);
      expect((await parsePermitArgs(["--input-file", path, "--commit"])).commit).toBe(true);
      await chmod(path, 0o644);
      await expect(parsePermitArgs(["--input-file", path])).rejects.toThrow("private");
      await chmod(path, 0o600);
      const link = join(root, "review-link.json");
      await symlink(path, link);
      await expect(parsePermitArgs(["--input-file", link])).rejects.toThrow("regular");
      await expect(parsePermitArgs(["--input-file", path, "--commit", "--commit"]))
        .rejects.toThrow("Usage");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

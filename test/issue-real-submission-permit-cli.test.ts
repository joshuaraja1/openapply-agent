import { describe, expect, it } from "vitest";
import { validatePermitDeployment } from "../src/cloud/issue-real-submission-permit-cli.js";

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
});

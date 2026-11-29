import { afterEach, describe, expect, it } from "vitest";
import { handler } from "../src/cloud/aws-provider-material-orphan-recovery-lambda.js";

const original = process.env.PROVIDER_RECOVERY_ENABLED;
afterEach(() => {
  if (original === undefined) delete process.env.PROVIDER_RECOVERY_ENABLED;
  else process.env.PROVIDER_RECOVERY_ENABLED = original;
});

describe("provider orphan recovery Lambda gate", () => {
  it("rejects invocation when the feature is disabled", async () => {
    process.env.PROVIDER_RECOVERY_ENABLED = "false";
    await expect(handler({ source: "aws.events",
      "detail-type": "Scheduled Event" })).rejects.toThrow("disabled");
  });

  it("rejects non-scheduled callers before opening AWS clients", async () => {
    process.env.PROVIDER_RECOVERY_ENABLED = "true";
    await expect(handler({ source: "manual" })).rejects.toThrow("Unsupported");
  });
});

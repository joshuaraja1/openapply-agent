import { afterEach, describe, expect, it, vi } from "vitest";
import { handler } from "../src/cloud/aws-trusted-greenhouse-post-lambda.js";

afterEach(() => vi.unstubAllEnvs());

describe("private Greenhouse sender activation gate", () => {
  it("returns no-store unavailable before constructing AWS clients when send is disabled", async () => {
    vi.stubEnv("TRUSTED_POST_SEND_ENABLED", "false");
    expect(await handler({ httpMethod: "POST" })).toEqual({
      statusCode: 503, headers: { "cache-control": "no-store" },
      body: "", isBase64Encoded: false,
    });
  });

  it("requires the full trusted environment before accepting an enabled request", async () => {
    vi.stubEnv("TRUSTED_POST_SEND_ENABLED", "true");
    vi.stubEnv("RUN_LEDGER_TABLE_NAME", "");
    await expect(handler({ httpMethod: "POST" })).rejects.toThrow(
      "Private Greenhouse sender missing RUN_LEDGER_TABLE_NAME");
  });
});

import { InvokeCommand } from "@aws-sdk/client-lambda";
import { describe, expect, it, vi } from "vitest";
import { createBrokeredRunState } from "../src/cloud/aws-run-state-broker-client.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const receiptArtifactId = "00000000-0000-4000-8000-000000000003";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "42" };

describe("brokered trusted receipt state", () => {
  it("preserves the exact run, reserved artifact, and digest required by the queue", async () => {
    const send = vi.fn(async (command: InvokeCommand) => {
      const request = JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString("utf8"));
      expect(request.request).toEqual({ operation: "readSubmission", job });
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({ status: "confirmed",
        runId, receiptArtifactId, receiptSha256: "a".repeat(64) })) };
    });
    const state = createBrokeredRunState({ send } as never,
      "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-artifact-broker",
      "test-capability", { candidateId, runId });
    await expect(state.journal.readSubmission(candidateId, job)).resolves.toEqual({
      status: "confirmed", runId, receiptArtifactId, receiptSha256: "a".repeat(64),
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

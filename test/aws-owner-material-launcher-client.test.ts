import { InvokeCommand } from "@aws-sdk/client-lambda";
import { describe, expect, it, vi } from "vitest";
import { createOwnerMaterialLauncherClient }
  from "../src/cloud/aws-owner-material-launcher-client.js";

const arn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-owner-material-launcher";
const kmsArn = "arn:aws:kms:us-east-1:123456789012:key/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const scope = { candidateId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222",
  leaseToken: "33333333-3333-4333-8333-333333333333",
  jobKey: `JOB#${"a".repeat(64)}`,
  leadId: "44444444-4444-4444-8444-444444444444", consentVersion: 1 };

describe("broker-only owner-material launcher client", () => {
  it("sends only exact scoped actions to a pinned launcher", async () => {
    const actions: string[] = [];
    const send = vi.fn(async (command: InvokeCommand) => {
      expect(command.input.FunctionName).toBe(arn);
      const event = JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString("utf8"));
      expect(event).toEqual({ action: event.action, ...scope });
      actions.push(event.action);
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify({ outcome:
        event.action === "launch" ? "started" : event.action === "status" ? "running" : "stopped" })) };
    });
    const client = createOwnerMaterialLauncherClient({ send } as never, arn, kmsArn);
    expect(await client.launch(scope)).toBe("started");
    expect(await client.status(scope)).toBe("running");
    expect(await client.stop(scope)).toBe("stopped");
    expect(actions).toEqual(["launch", "status", "stop"]);
  });

  it("rejects a different function and an ambiguous launcher response", async () => {
    expect(() => createOwnerMaterialLauncherClient({ send: vi.fn() } as never,
      arn.replace("owner-material-launcher", "artifact-broker"), kmsArn)).toThrow();
    expect(() => createOwnerMaterialLauncherClient({ send: vi.fn() } as never,
      arn.replace("123456789012", "210987654321"), kmsArn))
      .toThrow("authority differs");
    expect(() => createOwnerMaterialLauncherClient({ send: vi.fn() } as never,
      arn.replace("us-east-1", "us-west-2"), kmsArn))
      .toThrow("authority differs");
    const client = createOwnerMaterialLauncherClient({ send: vi.fn(async () => ({
      StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from("{}") })) } as never,
    arn, kmsArn);
    await expect(client.launch(scope)).rejects.toThrow("response unavailable");
  });
});

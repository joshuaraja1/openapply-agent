import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { describe, expect, it, vi } from "vitest";
import { stopCandidateOwnerTasksViaLambda, stopCandidateOwnerTasksViaLambdas }
  from "../src/hosted/owner-read-deletion-stop.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const arn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-owner-read";
const materialArn = "arn:aws:lambda:us-east-1:123456789012:function:openapply-staging-owner-material";

describe("owner read deletion stop bridge", () => {
  it("invokes only the exact configured Lambda and treats pending as a purge barrier", async () => {
    const send = vi.fn(async (command: InvokeCommand) => {
      expect(command.input.FunctionName).toBe(arn);
      expect(command.input.InvocationType).toBe("RequestResponse");
      expect(JSON.parse(Buffer.from(command.input.Payload as Uint8Array).toString())).toEqual({
        action: "stop-candidate", candidateId });
      return { StatusCode: 200, Payload: Buffer.from('{"outcome":"pending"}') };
    });
    expect(await stopCandidateOwnerTasksViaLambda(candidateId, arn,
      { send } as unknown as LambdaClient)).toBe("pending");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails closed on malformed identity, function error, or untrusted acknowledgement", async () => {
    const send = vi.fn(async (): Promise<{ StatusCode: number; Payload: Buffer; FunctionError?: string }> => ({ StatusCode: 200,
      Payload: Buffer.from('{"outcome":"stopped","untrusted":true}') }));
    const client = { send } as unknown as LambdaClient;
    await expect(stopCandidateOwnerTasksViaLambda("not-uuid", arn, client)).rejects.toThrow();
    await expect(stopCandidateOwnerTasksViaLambda(candidateId, "other-function", client)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    await expect(stopCandidateOwnerTasksViaLambda(candidateId, arn, client)).rejects.toThrow();
    send.mockResolvedValueOnce({ StatusCode: 200, FunctionError: "Unhandled",
      Payload: Buffer.from('{"outcome":"stopped"}') });
    await expect(stopCandidateOwnerTasksViaLambda(candidateId, arn, client)).rejects.toThrow();
  });

  it("attempts both owner task stops and keeps deletion pending until both stop", async () => {
    const send = vi.fn(async (command: InvokeCommand) => ({ StatusCode: 200,
      Payload: Buffer.from(command.input.FunctionName === materialArn
        ? '{"outcome":"pending"}' : '{"outcome":"stopped"}') }));
    expect(await stopCandidateOwnerTasksViaLambdas(candidateId,
      [arn, materialArn], { send } as unknown as LambdaClient)).toBe("pending");
    expect(send).toHaveBeenCalledTimes(2);
    send.mockRejectedValueOnce(new Error("read stop unavailable"));
    await expect(stopCandidateOwnerTasksViaLambdas(candidateId,
      [arn, materialArn], { send } as unknown as LambdaClient)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(4);
  });
});

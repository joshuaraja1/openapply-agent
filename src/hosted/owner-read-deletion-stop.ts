import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";

const uuid = z.uuid();
const responseSchema = z.strictObject({ outcome: z.enum(["stopped", "pending"]) });
const functionArn = /^arn:aws[a-z-]*:lambda:[a-z0-9-]+:\d{12}:function:[A-Za-z0-9_-]+$/;

/** A deletion tombstone is written before this call. The owner launcher
 * returns `stopped` only after ECS confirms every owner task is stopped. */
export async function stopCandidateOwnerTasksViaLambda(candidateId: string,
  launcherArn: string, lambda: Pick<LambdaClient, "send">): Promise<"stopped" | "pending"> {
  const id = uuid.parse(candidateId);
  if (!functionArn.test(launcherArn)) throw new Error("Owner stop target unavailable");
  const result = await lambda.send(new InvokeCommand({ FunctionName: launcherArn,
    InvocationType: "RequestResponse",
    Payload: Buffer.from(JSON.stringify({ action: "stop-candidate", candidateId: id })) }));
  if (result.StatusCode !== 200 || result.FunctionError || !result.Payload
    || result.Payload.byteLength > 1024) throw new Error("Owner stop acknowledgement unavailable");
  let decoded: unknown;
  try { decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.Payload)); }
  catch { throw new Error("Owner stop acknowledgement unavailable"); }
  return responseSchema.parse(decoded).outcome;
}

/** Attempt every configured owner-task stop before deciding whether purge may proceed. */
export async function stopCandidateOwnerTasksViaLambdas(candidateId: string,
  launcherArns: readonly string[], lambda: Pick<LambdaClient, "send">):
    Promise<"stopped" | "pending"> {
  if (!launcherArns.length || launcherArns.length > 2
    || new Set(launcherArns).size !== launcherArns.length)
    throw new Error("Owner stop targets unavailable");
  const outcomes = await Promise.allSettled(launcherArns.map(arn =>
    stopCandidateOwnerTasksViaLambda(candidateId, arn, lambda)));
  if (outcomes.some(outcome => outcome.status === "rejected"))
    throw new Error("Owner stop acknowledgement unavailable");
  return outcomes.some(outcome => outcome.status === "fulfilled"
    && outcome.value === "pending") ? "pending" : "stopped";
}

import { InvokeCommand, type LambdaClient } from "@aws-sdk/client-lambda";
import { z } from "zod";
import type { OwnerReadLaunchScope } from "./owner-read-launcher.js";

const arn = z.string().regex(/^arn:(aws[a-z-]*):lambda:([a-z0-9-]+):(\d{12}):function:openapply-staging-owner-material-launcher$/);
const kmsArn = z.string().regex(/^arn:(aws[a-z-]*):kms:([a-z0-9-]+):(\d{12}):key\/[a-f0-9-]+$/);
const outcomes = {
  launch: z.enum(["started", "existing", "capacity_busy", "stopped"]),
  status: z.enum(["running", "stopped"]),
  stop: z.enum(["stopped", "stopping", "waiting"]),
};

/** The broker alone calls this exact launcher. Browser tasks have no direct
 * permission to invoke its stop-candidate or sweep actions. */
export function createOwnerMaterialLauncherClient(lambda: Pick<LambdaClient, "send">,
  functionArn: string, artifactKmsKeyArn: string) {
  const pinned = arn.parse(functionArn);
  const key = kmsArn.parse(artifactKmsKeyArn);
  const launcherAuthority = /^arn:(aws[a-z-]*):lambda:([a-z0-9-]+):(\d{12}):/.exec(pinned)!;
  const keyAuthority = /^arn:(aws[a-z-]*):kms:([a-z0-9-]+):(\d{12}):/.exec(key)!;
  if (launcherAuthority[1] !== keyAuthority[1]
    || launcherAuthority[2] !== keyAuthority[2]
    || launcherAuthority[3] !== keyAuthority[3]) {
    throw new Error("Owner material launcher authority differs from artifact account");
  }
  async function invoke<K extends keyof typeof outcomes>(action: K,
    scope: OwnerReadLaunchScope): Promise<z.infer<(typeof outcomes)[K]>> {
    const result = await lambda.send(new InvokeCommand({ FunctionName: pinned,
      InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify({
        action, ...scope }), "utf8") }));
    if (result.StatusCode !== 200 || result.FunctionError || !result.Payload
      || result.Payload.byteLength > 1024) {
      throw new Error("Owner material launcher response unavailable");
    }
    let decoded: unknown;
    try { decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.Payload)); }
    catch { throw new Error("Owner material launcher response unavailable"); }
    const envelope = z.strictObject({ outcome: z.string() }).parse(decoded);
    return outcomes[action].parse(envelope.outcome) as z.infer<(typeof outcomes)[K]>;
  }
  return {
    launch: (scope: OwnerReadLaunchScope) => invoke("launch", scope),
    status: (scope: OwnerReadLaunchScope) => invoke("status", scope),
    stop: (scope: OwnerReadLaunchScope) => invoke("stop", scope),
  };
}

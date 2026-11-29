import { DescribeTasksCommand, StopTaskCommand, type ECSClient } from "@aws-sdk/client-ecs";
import { z } from "zod";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const clusterArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/);
const definitionArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[A-Za-z0-9_-]+:\d+$/);
const taskArn = z.string().regex(/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[a-f0-9]{32}$/);

/** Only a separately reviewed sign-in launcher may bind an intent to this
 * exact task. A missing task or uncertain ECS response never proves STOPPED. */
export function createSiteSignInOwnerStop(config: {
  clusterArn: string; taskDefinitionArn: string;
}, ecs: Pick<ECSClient, "send">,
sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const cluster = clusterArn.parse(config.clusterArn);
  const definition = definitionArn.parse(config.taskDefinitionArn);
  const prefix = cluster.replace(":cluster/", ":task/") + "/";
  const identity = (arn: string) => arn.split(":").slice(0, 5).join(":");
  if (identity(cluster) !== identity(definition)) throw new Error("Sign-in task and cluster accounts differ");

  return async (candidateId: string, ownerTaskArn: string): Promise<void> => {
    const candidate = uuid.parse(candidateId);
    const task = taskArn.parse(ownerTaskArn);
    if (!task.startsWith(prefix)) throw new Error("Sign-in task cluster differs");
    async function describe(): Promise<"running" | "stopped"> {
      const result = await ecs.send(new DescribeTasksCommand({ cluster,
        tasks: [task], include: ["TAGS"] }));
      if (result.failures?.length || result.tasks?.length !== 1) throw new Error("Sign-in task state unavailable");
      const row = result.tasks[0]!;
      if (row.taskArn !== task || row.clusterArn !== cluster
        || row.taskDefinitionArn !== definition
        || !row.tags?.some(tag => tag.key === "openapply-candidate-id" && tag.value === candidate)
        || !row.tags?.some(tag => tag.key === "openapply-purpose" && tag.value === "site-sign-in")) {
        throw new Error("Sign-in task identity differs");
      }
      if (row.lastStatus === "STOPPED") return "stopped";
      if (!["PROVISIONING", "PENDING", "ACTIVATING", "RUNNING", "DEACTIVATING", "STOPPING", "DEPROVISIONING"].includes(row.lastStatus ?? "")) {
        throw new Error("Sign-in task state is unknown");
      }
      return "running";
    }
    if (await describe() === "stopped") return;
    await ecs.send(new StopTaskCommand({ cluster, task,
      reason: "OpenApply site session save or recovery" }));
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(250);
      if (await describe() === "stopped") return;
    }
    throw new Error("Sign-in task stop is pending");
  };
}

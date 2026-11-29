import { DescribeTasksCommand, ECSClient, ListTasksCommand, StopTaskCommand }
  from "@aws-sdk/client-ecs";
import { stopExpiredOwnerTasks } from "./owner-stop-watchdog.js";

const ecs = new ECSClient({});

/** EventBridge invokes this with a fixed schedule. The event body is ignored;
 * only stack-owned environment values select a cluster and task definition. */
export async function handler(): Promise<{ scanned: number; stopped: number; malformed: number }> {
  if (process.env.ENABLE_SYNTHETIC_OWNER_WATCHDOG !== "true") {
    throw new Error("Synthetic owner watchdog is disabled");
  }
  const clusterArn = process.env.OWNER_CLUSTER_ARN;
  const taskDefinitionArn = process.env.OWNER_TASK_DEFINITION_ARN;
  if (!clusterArn || !taskDefinitionArn) throw new Error("Owner watchdog identity is unavailable");
  return stopExpiredOwnerTasks({ clusterArn, taskDefinitionArn,
    nowEpoch: Math.floor(Date.now() / 1000) }, {
    listTasks: async nextToken => {
      const response = await ecs.send(new ListTasksCommand({ cluster: clusterArn,
        family: "openapply-staging-synthetic-owner-runtime", desiredStatus: "RUNNING",
        maxResults: 100, ...(nextToken ? { nextToken } : {}) }));
      return { taskArns: response.taskArns ?? [], nextToken: response.nextToken };
    },
    describeTasks: async taskArns => {
      const response = await ecs.send(new DescribeTasksCommand({ cluster: clusterArn,
        tasks: taskArns, include: ["TAGS"] }));
      if (response.failures?.length) throw new Error("Owner task describe failed");
      return response.tasks ?? [];
    },
    stopTask: async (taskArn, reason) => {
      await ecs.send(new StopTaskCommand({ cluster: clusterArn, task: taskArn, reason }));
    },
  });
}

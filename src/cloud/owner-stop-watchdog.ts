/** Independent, schedule-driven fail-safe for the synthetic owner task. It is
 * deliberately separate from the task's PID-1 process watchdog. */
/** Start stopping at ten minutes, leaving five minutes before the receipt
 * reservation boundary for schedule delay and ECS task termination. */
export const OWNER_STOP_AGE_SECONDS = 600;
export const OWNER_LEASE_TAG = "openapply:owner-lease";
export const OWNER_MODE_TAG = "openapply:owner-runtime";

export interface OwnerTask {
  taskArn?: string | undefined;
  clusterArn?: string | undefined;
  taskDefinitionArn?: string | undefined;
  createdAt?: Date | undefined;
  lastStatus?: string | undefined;
  startedBy?: string | undefined;
  tags?: Array<{ key?: string | undefined; value?: string | undefined }> | undefined;
}

export interface OwnerStopPorts {
  listTasks(nextToken?: string): Promise<{ taskArns: string[]; nextToken?: string | undefined }>;
  describeTasks(taskArns: string[]): Promise<OwnerTask[]>;
  stopTask(taskArn: string, reason: string): Promise<void>;
}

export interface OwnerStopConfig {
  clusterArn: string;
  taskDefinitionArn: string;
  nowEpoch: number;
}

const taskId = /^[a-f0-9]{32}$/;
const leaseId = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function taskPrefix(clusterArn: string): string {
  const match = /^arn:([^:]+):ecs:([^:]+):([0-9]{12}):cluster\/([A-Za-z0-9_-]+)$/.exec(clusterArn);
  if (!match) throw new Error("Exact owner cluster ARN is required");
  return `arn:${match[1]}:ecs:${match[2]}:${match[3]}:task/${match[4]}/`;
}

export async function stopExpiredOwnerTasks(config: OwnerStopConfig,
  ports: OwnerStopPorts): Promise<{ scanned: number; stopped: number; malformed: number }> {
  const prefix = taskPrefix(config.clusterArn);
  const definition = /^arn:([^:]+):ecs:([^:]+):([0-9]{12}):task-definition\/openapply-staging-synthetic-owner-runtime:[1-9][0-9]*$/.exec(
    config.taskDefinitionArn);
  if (!definition || !prefix.startsWith(`arn:${definition[1]}:ecs:${definition[2]}:${definition[3]}:`)
    || !Number.isSafeInteger(config.nowEpoch) || config.nowEpoch < 0) {
    throw new Error("Exact synthetic owner task definition and clock are required");
  }
  let scanned = 0;
  let stopped = 0;
  let malformed = 0;
  let nextToken: string | undefined;
  const seenTokens = new Set<string>();
  for (let page = 0; page < 10; page++) {
    const listed = await ports.listTasks(nextToken);
    if (listed.taskArns.length > 100) throw new Error("Owner task list exceeded page limit");
    if (listed.taskArns.some(arn => !arn.startsWith(prefix)
      || !taskId.test(arn.slice(prefix.length)))) {
      throw new Error("Owner task list returned another cluster");
    }
    if (listed.taskArns.length) {
      const described = await ports.describeTasks(listed.taskArns);
      if (described.length !== listed.taskArns.length
        || new Set(described.map(task => task.taskArn)).size !== described.length
        || described.some(task => !task.taskArn || !listed.taskArns.includes(task.taskArn))) {
        throw new Error("Owner task description is incomplete");
      }
      for (const task of described) {
        scanned++;
        if (task.clusterArn !== config.clusterArn
          || !task.taskDefinitionArn?.startsWith(config.taskDefinitionArn.replace(/:[1-9][0-9]*$/, ":"))) {
          throw new Error("Owner task description is outside the dedicated family");
        }
        if (task.lastStatus === "STOPPED") continue;
        const currentRevision = task.taskDefinitionArn === config.taskDefinitionArn;
        const tags = new Map(task.tags?.map(tag => [tag.key, tag.value]));
        const validTags = tags.get(OWNER_MODE_TAG) === "synthetic"
          && leaseId.test(tags.get(OWNER_LEASE_TAG) ?? "")
          && task.startedBy === tags.get(OWNER_LEASE_TAG);
        const created = task.createdAt instanceof Date
          && Number.isFinite(task.createdAt.getTime())
          ? Math.floor(task.createdAt.getTime() / 1000) : undefined;
        const age = created === undefined ? undefined : config.nowEpoch - created;
        if (currentRevision && validTags && age !== undefined && age >= 0
          && age < OWNER_STOP_AGE_SECONDS) continue;
        if (!currentRevision || !validTags || age === undefined || age < 0) malformed++;
        await ports.stopTask(task.taskArn!, "OpenApply synthetic owner runtime deadline");
        stopped++;
      }
    }
    nextToken = listed.nextToken;
    if (!nextToken) return { scanned, stopped, malformed };
    if (seenTokens.has(nextToken)) throw new Error("Owner task pagination repeated a token");
    seenTokens.add(nextToken);
  }
  throw new Error("Owner task pagination exceeded scan limit");
}

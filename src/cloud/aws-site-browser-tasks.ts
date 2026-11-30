import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import type { SiteBrowserRelayScope } from "../hosted/site-browser-relay-http.js";
import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand, StopTaskCommand,
  type ECSClient, type Task } from "@aws-sdk/client-ecs";
import type { SiteConnectIntent } from "./aws-site-connect-intent.js";
import { canonicalSiteHost } from "./hosted-site-session.js";

type SiteBrowserTaskConfig = {
  clusterArn: string;
  taskDefinitionArn: string;
  privateSubnet: string;
  securityGroup: string;
};
type HandoffScope = Pick<SiteConnectIntent, "candidateId" | "handoffId" | "siteHost">;

export class AwsSiteBrowserTasks {
  private readonly taskPrefix: string;

  constructor(private readonly ecs: Pick<ECSClient, "send">, private readonly config: SiteBrowserTaskConfig) {
    const cluster = /^(arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}):cluster\/([a-zA-Z0-9_-]+)$/.exec(config.clusterArn);
    if (!cluster || !/^subnet-[a-f0-9]+$/.test(config.privateSubnet)
      || !/^sg-[a-f0-9]+$/.test(config.securityGroup)
      || !/^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task-definition\/[a-zA-Z0-9_-]+:[1-9][0-9]*$/.test(config.taskDefinitionArn)
      || !config.taskDefinitionArn.startsWith(cluster[1] + ":task-definition/")) {
      throw new Error("Invalid private browser task configuration");
    }
    this.taskPrefix = `${cluster[1]}:task/${cluster[2]}/`;
  }

  private startedBy(scope: HandoffScope): string {
    return "sc-" + createHash("sha256")
      .update(JSON.stringify([scope.candidateId, scope.handoffId, canonicalSiteHost(scope.siteHost)]))
      .digest("hex").slice(0, 32);
  }

  private ownsTask(task: Task, scope: HandoffScope): boolean {
    return !!task.taskArn?.startsWith(this.taskPrefix) && task.clusterArn === this.config.clusterArn
      && task.taskDefinitionArn === this.config.taskDefinitionArn && task.startedBy === this.startedBy(scope);
  }

  /** Verify the identity and lifecycle of both tasks before a replacement can
   * read a private checkpoint. Missing ECS records cannot prove a stop. */
  async requireStoppedReplacement(original: SiteBrowserRelayScope,
    replacement: SiteBrowserRelayScope): Promise<void> {
    if (original.candidateId !== replacement.candidateId || original.siteHost !== replacement.siteHost
      || original.handoffId === replacement.handoffId || original.ownerTaskArn === replacement.ownerTaskArn
      || !original.ownerTaskArn.startsWith(this.taskPrefix)
      || !replacement.ownerTaskArn.startsWith(this.taskPrefix)) {
      throw new Error("Browser replacement is outside the original handoff scope");
    }
    const result = await this.ecs.send(new DescribeTasksCommand({
      cluster: this.config.clusterArn, tasks: [original.ownerTaskArn, replacement.ownerTaskArn],
    }));
    const stopped = result.tasks?.find(task => task.taskArn === original.ownerTaskArn);
    const running = result.tasks?.find(task => task.taskArn === replacement.ownerTaskArn);
    if (result.failures?.length || result.tasks?.length !== 2 || !stopped || !running
      || !this.ownsTask(stopped, original) || !this.ownsTask(running, replacement)
      || stopped.launchType !== "FARGATE" || stopped.lastStatus !== "STOPPED"
      || running.launchType !== "FARGATE" || running.lastStatus !== "RUNNING" || running.desiredStatus !== "RUNNING") {
      throw new Error("Browser replacement is waiting for verified Fargate tasks");
    }
  }

  /** Resolve the one running task recorded in the intent. The IP comes
   * from ECS attachments and is never accepted from a relay request. */
  async relayAddress(scope: SiteBrowserRelayScope): Promise<string> {
    if (!scope.ownerTaskArn.startsWith(this.taskPrefix)) throw new Error("Browser task is outside the private cluster");
    const result = await this.ecs.send(new DescribeTasksCommand({
      cluster: this.config.clusterArn, tasks: [scope.ownerTaskArn],
    }));
    const task = result.tasks?.[0];
    if (result.failures?.length || result.tasks?.length !== 1 || !task
      || task.taskArn !== scope.ownerTaskArn || !this.ownsTask(task, scope)
      || task.lastStatus !== "RUNNING" || task.desiredStatus !== "RUNNING") {
      throw new Error("Private browser task is unavailable");
    }
    const network = task.attachments?.filter(item => item.type === "ElasticNetworkInterface");
    const attachment = network?.[0];
    if (network?.length !== 1 || !attachment || attachment.status !== "ATTACHED") {
      throw new Error("Private browser task attachment is unavailable");
    }
    const values = (name: string) => attachment.details?.filter(detail => detail.name === name)
      .map(detail => detail.value) ?? [];
    const subnets = values("subnetId");
    const addresses = values("privateIPv4Address");
    const address = addresses[0];
    if (subnets.length !== 1 || subnets[0] !== this.config.privateSubnet
      || addresses.length !== 1 || !address || !isIPv4(address)
      || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(address)) {
      throw new Error("Private browser task address is unavailable");
    }
    return address;
  }

  /** The caller must check the account and reserve the exact intent first.
   * Retrying the same handoff always sends the same ECS token and inputs. */
  async launch(intent: SiteConnectIntent, nowEpoch = Math.floor(Date.now() / 1000)): Promise<string> {
    if (intent.state !== "pending" || intent.ownerTaskArn || intent.expiresAtEpoch <= nowEpoch) {
      throw new Error("Browser handoff cannot start");
    }
    const startedBy = this.startedBy(intent);
    const result = await this.ecs.send(new RunTaskCommand({
      cluster: this.config.clusterArn, taskDefinition: this.config.taskDefinitionArn,
      launchType: "FARGATE", count: 1, startedBy, clientToken: startedBy, enableExecuteCommand: false,
      networkConfiguration: { awsvpcConfiguration: {
        subnets: [this.config.privateSubnet], securityGroups: [this.config.securityGroup],
        assignPublicIp: "DISABLED",
      } },
      overrides: { containerOverrides: [{ name: "site-browser", environment: [
        { name: "OPENAPPLY_CANDIDATE_ID", value: intent.candidateId },
        { name: "OPENAPPLY_SITE_HANDOFF_ID", value: intent.handoffId },
        { name: "OPENAPPLY_SITE_HOST", value: intent.siteHost },
        { name: "OPENAPPLY_SITE_BROWSER_DEFINITION", value: this.config.taskDefinitionArn },
        { name: "OPENAPPLY_SITE_HANDOFF_EXPIRES_EPOCH", value: String(intent.expiresAtEpoch) },
      ] }] },
    }));
    const task = result.tasks?.[0];
    if (result.failures?.length || result.tasks?.length !== 1 || !task?.taskArn || !this.ownsTask(task, intent)) {
      throw new Error("Browser task launch requires reconciliation");
    }
    return task.taskArn;
  }

  /** The cleanup caller fences input and relaunch before stopping. A lost
   * launch reply can be reconciled by startedBy. No task listing is taken as
   * proof of stop, since the ECS index is eventually consistent. */
  async stop(scope: HandoffScope, knownTaskArn?: string): Promise<"pending" | "stopped"> {
    let arn = knownTaskArn;
    if (!arn) {
      const listed = await this.ecs.send(new ListTasksCommand({
        cluster: this.config.clusterArn, startedBy: this.startedBy(scope),
      }));
      if (listed.nextToken || listed.taskArns?.length !== 1) return "pending";
      arn = listed.taskArns[0];
    }
    if (!arn?.startsWith(this.taskPrefix)) throw new Error("Browser task is outside the private cluster");
    const result = await this.ecs.send(new DescribeTasksCommand({ cluster: this.config.clusterArn, tasks: [arn] }));
    const task = result.tasks?.[0];
    if (result.failures?.length || result.tasks?.length !== 1 || !task) return "pending";
    if (task.taskArn !== arn || !this.ownsTask(task, scope)) throw new Error("Browser task scope changed");
    if (task.lastStatus === "STOPPED") return "stopped";
    if (task.desiredStatus !== "STOPPED") {
      await this.ecs.send(new StopTaskCommand({ cluster: this.config.clusterArn, task: arn,
        reason: "OpenApply private browser handoff ended" }));
    }
    return "pending";
  }
}

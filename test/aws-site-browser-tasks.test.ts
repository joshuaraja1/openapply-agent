import { DescribeTasksCommand, ListTasksCommand, RunTaskCommand, StopTaskCommand } from "@aws-sdk/client-ecs";
import { expect, it, vi } from "vitest";
import { AwsSiteBrowserTasks } from "../src/cloud/aws-site-browser-tasks.js";
import type { SiteConnectIntent } from "../src/cloud/aws-site-connect-intent.js";

const ecs = "arn:aws:ecs:us-east-1:123456789012";
const config = { clusterArn: ecs + ":cluster/private", taskDefinitionArn: ecs + ":task-definition/site-browser:7",
  privateSubnet: "subnet-abc123", securityGroup: "sg-def456" };
const arn = ecs + ":task/private/abc123";
const intent: SiteConnectIntent = {
  candidateId: "00000000-0000-4000-8000-000000000001", handoffId: "00000000-0000-4000-8000-000000000002",
  pk: "CANDIDATE#00000000-0000-4000-8000-000000000001", sk: "CONNECT#00000000-0000-4000-8000-000000000002",
  siteHost: "jobs.example.test", state: "pending", createdAtEpoch: 1000, expiresAtEpoch: 1600, ttlEpoch: 87400,
};

it("retries the same private launch and stops only the exact handoff task", async () => {
  let startedBy: string | undefined;
  let stopped = false;
  const launchInputs: RunTaskCommand["input"][] = [];
  const send = vi.fn(async (command: RunTaskCommand | ListTasksCommand | DescribeTasksCommand | StopTaskCommand) => {
    const task = () => ({ taskArn: arn, clusterArn: config.clusterArn,
      taskDefinitionArn: config.taskDefinitionArn, startedBy, lastStatus: stopped ? "STOPPED" : "RUNNING" });
    if (command instanceof RunTaskCommand) {
      startedBy = command.input.startedBy;
      launchInputs.push(command.input);
      return { tasks: [task()] };
    }
    if (command instanceof ListTasksCommand) {
      expect(command.input.startedBy).toBe(startedBy);
      return { taskArns: [arn] };
    }
    if (command instanceof DescribeTasksCommand) return { tasks: [task()] };
    stopped = true;
    return {};
  });
  const tasks = new AwsSiteBrowserTasks({ send }, config);
  await expect(tasks.launch(intent, 1001)).resolves.toBe(arn);
  await expect(tasks.launch(intent, 1002)).resolves.toBe(arn);
  expect(launchInputs).toHaveLength(2);
  expect(launchInputs[0]).toEqual(launchInputs[1]);
  expect(launchInputs[0]).toMatchObject({ taskDefinition: config.taskDefinitionArn, count: 1,
    launchType: "FARGATE", enableExecuteCommand: false, clientToken: startedBy,
    networkConfiguration: { awsvpcConfiguration: { assignPublicIp: "DISABLED",
      subnets: [config.privateSubnet], securityGroups: [config.securityGroup] } } });
  await expect(tasks.stop({ ...intent, siteHost: "other.example.test" }, arn)).rejects.toThrow("scope changed");
  await expect(tasks.stop(intent, arn.replace("/private/", "/unrelated/"))).rejects.toThrow("outside");
  await expect(tasks.stop(intent)).resolves.toBe("pending");
  await expect(tasks.stop(intent, arn)).resolves.toBe("stopped");
  await expect(tasks.launch(intent, 1600)).rejects.toThrow("cannot start");
  expect(send.mock.calls.filter(([command]) => command instanceof StopTaskCommand)).toHaveLength(1);
});

it("keeps cleanup pending when a lost launch cannot yet be accounted for", async () => {
  const send = vi.fn(async () => ({ taskArns: [] }));
  await expect(new AwsSiteBrowserTasks({ send }, config).stop(intent)).resolves.toBe("pending");
  expect(send).toHaveBeenCalledTimes(1);
});

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { DescribeTasksCommand, ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { AwsSiteBrowserTasks } from "../dist/src/cloud/aws-site-browser-tasks.js";
import { DynamoSiteConnectIntents } from "../dist/src/cloud/aws-site-connect-intent.js";

const region = "us-east-1";
const stack = "openapply-staging-site-browser-fixture";
const outputs = Object.fromEntries(JSON.parse(execFileSync("aws", ["cloudformation", "describe-stacks",
  "--region", region, "--stack-name", stack, "--query", "Stacks[0].Outputs", "--output", "json"],
{ encoding: "utf8" })).map(output => [output.OutputKey, output.OutputValue]));
const ecs = new ECSClient({ region });
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const intents = new DynamoSiteConnectIntents(db, outputs.RegistryName);
const tasks = new AwsSiteBrowserTasks(ecs, { clusterArn: outputs.ClusterArn,
  taskDefinitionArn: outputs.TaskDefinitionArn, privateSubnet: outputs.PrivateSubnet,
  securityGroup: outputs.TaskSecurityGroup });
const candidateId = randomUUID();
const handoffId = await intents.begin(candidateId, "site-browser-fixture.example.test");
const intent = await intents.read(candidateId, handoffId);
if (!intent) throw new Error("Disposable fixture intent is unavailable");
let taskArn;
let stopped = false;
try {
  taskArn = await tasks.launch(intent);
  console.log("Fargate registration fixture task", taskArn.split("/").at(-1));
  for (let i = 0; i < 48; ++i) {
    const current = await intents.read(candidateId, handoffId);
    if (current?.ownerTaskArn === taskArn && current.ownerRelayFingerprint && current.ownerRelayCertificate) {
      console.log("Private API bound the browser certificate to this exact task");
      break;
    }
    const observed = await ecs.send(new DescribeTasksCommand({ cluster: outputs.ClusterArn, tasks: [taskArn] }));
    if (observed.tasks?.[0]?.lastStatus === "STOPPED") {
      throw new Error("Fargate stopped before registering the certificate");
    }
    if (i === 47) throw new Error("Fargate did not register its certificate");
    await wait(5000);
  }
} finally {
  for (let i = 0; i < 36; ++i) {
    if (await tasks.stop(intent, taskArn) === "stopped") { stopped = true; break; }
    await wait(5000);
  }
  if (!stopped) throw new Error("Fixture task stop is pending");
  await db.send(new DeleteCommand({ TableName: outputs.RegistryName,
    Key: { pk: intent.pk, sk: intent.sk },
    ConditionExpression: "candidateId=:candidate AND handoffId=:handoff",
    ExpressionAttributeValues: { ":candidate": candidateId, ":handoff": handoffId } }));
  console.log("ECS confirmed the fixture task stopped and its disposable handoff was removed");
  ecs.destroy();
  db.destroy();
}

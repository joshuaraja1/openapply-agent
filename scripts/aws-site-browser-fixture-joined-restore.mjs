import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { DescribeTasksCommand, ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { AwsSiteBrowserTasks } from "../dist/src/cloud/aws-site-browser-tasks.js";
import { AwsSiteBrowserFixtureDrafts, fixtureSiteHost } from "../dist/src/cloud/aws-site-browser-fixture-drafts.js";
import { DynamoSiteConnectIntents } from "../dist/src/cloud/aws-site-connect-intent.js";

const region = "us-east-1";
const app = "https://staging.openapplyagent.xyz";
const stdin = [];
for await (const chunk of process.stdin) stdin.push(chunk);
const { token, candidateId } = JSON.parse(Buffer.concat(stdin).toString("utf8"));
if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
  || !/^[a-f0-9-]{36}$/.test(candidateId)) throw new Error("Fixture authentication unavailable");

const aws = args => execFileSync("aws", ["--region", region, ...args], { encoding: "utf8" }).trim();
const config = Object.fromEntries(JSON.parse(aws(["cloudformation", "describe-stacks",
  "--stack-name", "openapply-staging-site-browser-fixture", "--query", "Stacks[0].Outputs", "--output", "json"]))
  .map(out => [out.OutputKey, out.OutputValue]));
const ecs = new ECSClient({ region });
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const intents = new DynamoSiteConnectIntents(db, config.RegistryName);
const drafts = new AwsSiteBrowserFixtureDrafts(db, config.RegistryName, "openapply-staging-run-ledger");
const tasks = new AwsSiteBrowserTasks(ecs, { clusterArn: config.ClusterArn,
  taskDefinitionArn: config.TaskDefinitionArn, privateSubnet: config.PrivateSubnet, securityGroup: config.TaskSecurityGroup });
const now = () => Math.floor(Date.now() / 1000);
const firstId = await intents.begin(candidateId, fixtureSiteHost);
const first = await intents.read(candidateId, firstId);
if (!first) throw new Error("Original fixture handoff is unavailable");

const call = (id, body, suffix = "", bearer = token) => fetch(app + "/api/site-browser/" + id + suffix, {
  method: body ? "POST" : "GET", headers: { origin: app, authorization: "Bearer " + bearer,
    ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  signal: AbortSignal.timeout(15000),
});
async function ready(id) {
  for (let i = 0; i < 52; ++i) {
    const row = await intents.read(candidateId, id);
    if (row?.ownerTaskArn && row.ownerRelayCertificate) return row;
    await wait(4000);
  }
  throw new Error("Fixture task did not register");
}
async function send(id, command) {
  const response = await call(id, command);
  if (response.status !== 204) {
    await response.body?.cancel();
    throw new Error("Dashboard input failed (" + response.status + ")");
  }
}
async function confirmStopped(scope, arn) {
  for (let i = 0; i < 50; ++i) {
    if (await tasks.stop(scope, arn) === "stopped") return;
    await wait(3500);
  }
  throw new Error("Fixture stopped state is unconfirmed");
}
async function remove(sk) {
  await db.send(new DeleteCommand({ TableName: config.RegistryName,
    Key: { pk: first.pk, sk }, ConditionExpression: "candidateId=:candidate",
    ExpressionAttributeValues: { ":candidate": candidateId } }));
}
let firstTask;
let second;
let replacementId;
let checkpoint;
try {
  firstTask = await tasks.launch(first);
  console.log("Original Fargate task", firstTask.split("/").at(-1));
  await ready(firstId);
  const denied = await call(firstId, { acknowledgement: "Save fictional draft" }, "/save", "bad.invalid.token");
  if (denied.status !== 401) throw new Error("Dashboard accepted invalid Save authentication");
  const value = "Fictional dashboard draft " + randomUUID();
  const digest = createHash("sha256").update(value).digest("hex");
  await send(firstId, { kind: "key", key: "Tab" });
  await send(firstId, { kind: "text", text: value });
  for (let i = 0; i < 55; ++i) {
    const response = await call(firstId, { acknowledgement: "Save fictional draft" }, "/save");
    if (response.status !== 202) {
      await response.body?.cancel();
      throw new Error("Dashboard Save did not complete (" + response.status + ")");
    }
    const saved = await response.json();
    if (saved.state === "restarting" && /^[a-f0-9-]{36}$/.test(saved.handoffId)) {
      replacementId = saved.handoffId;
      break;
    }
    if (saved.state !== "stopping") throw new Error("Invalid Save progress");
    await wait(3000);
  }
  if (!replacementId || replacementId === firstId) throw new Error("Dashboard did not launch a replacement");
  const stopped = await ecs.send(new DescribeTasksCommand({ cluster: config.ClusterArn, tasks: [firstTask] }));
  if (stopped.tasks?.[0]?.lastStatus !== "STOPPED") throw new Error("Original task is still active");
  checkpoint = await drafts.read(candidateId, replacementId, now());
  if (checkpoint?.originalTask !== firstTask || checkpoint.value !== value) {
    throw new Error("Dashboard checkpoint differs from the typed fixture edit");
  }
  second = await ready(replacementId);
  if (second.ownerTaskArn === firstTask) throw new Error("The original task handled restore");
  const secondId = second.ownerTaskArn.split("/").at(-1);
  console.log("Replacement Fargate task", secondId);
  const frame = await call(replacementId);
  if (frame.status !== 200 || frame.headers.get("content-type") !== "image/jpeg") {
    throw new Error("Replacement browser did not return a dashboard frame");
  }
  await frame.arrayBuffer();
  let restored = false;
  for (let i = 0; i < 10; ++i) {
    const messages = JSON.parse(aws(["logs", "get-log-events", "--log-group-name", "/openapply/staging/site-browser-fixture",
      "--log-stream-name", "fixture/site-browser/" + secondId, "--query", "events[].message", "--output", "json"]));
    if (messages.includes("Fictional draft restored sha256:" + digest)) { restored = true; break; }
    await wait(2500);
  }
  if (!restored) throw new Error("Replacement did not confirm the exact restored form value");
  console.log("Signed-in staging Save verified the exact unsaved edit in a second Fargate task");
} finally {
  checkpoint ??= await drafts.readForSave(candidateId, firstId, now());
  if (checkpoint) {
    const target = second ?? await intents.read(candidateId, checkpoint.replacementId);
    if (target && (target.ownerTaskArn || replacementId)) await confirmStopped(target, target.ownerTaskArn);
    if (target) await remove(target.sk);
    await remove(checkpoint.sk);
  }
  if (firstTask) await confirmStopped(first, firstTask);
  await remove(first.sk);
  ecs.destroy();
  db.destroy();
  console.log("Removed the disposable fixture checkpoint and handoffs");
}

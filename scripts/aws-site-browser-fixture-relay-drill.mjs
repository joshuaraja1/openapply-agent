import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { ECSClient } from "@aws-sdk/client-ecs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { AwsSiteBrowserTasks } from "../dist/src/cloud/aws-site-browser-tasks.js";
import { DynamoSiteConnectIntents } from "../dist/src/cloud/aws-site-connect-intent.js";

const region = "us-east-1";
const appOrigin = "https://staging.openapplyagent.xyz";
const stdin = [];
for await (const chunk of process.stdin) stdin.push(chunk);
const { token, fixtureCandidate } = JSON.parse(Buffer.concat(stdin).toString("utf8"));
if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
  || !/^[a-f0-9-]{36}$/.test(fixtureCandidate)) throw new Error("Fictional test authentication is unavailable");

const outputs = stack => Object.fromEntries(JSON.parse(execFileSync("aws", ["cloudformation", "describe-stacks",
  "--region", region, "--stack-name", stack, "--query", "Stacks[0].Outputs", "--output", "json"],
{ encoding: "utf8" })).map(output => [output.OutputKey, output.OutputValue]));
const fixture = outputs("openapply-staging-site-browser-fixture");
const relay = outputs("openapply-staging-site-browser-fixture-relay");
const relayOrigin = process.env.OPENAPPLY_FIXTURE_RELAY_VIA_DASHBOARD === "1" ? appOrigin : relay.RelayApiOrigin;
const ecs = new ECSClient({ region });
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
const intents = new DynamoSiteConnectIntents(db, fixture.RegistryName);
const tasks = new AwsSiteBrowserTasks(ecs, { clusterArn: fixture.ClusterArn,
  taskDefinitionArn: fixture.TaskDefinitionArn, privateSubnet: fixture.PrivateSubnet,
  securityGroup: fixture.TaskSecurityGroup });
const handoffId = await intents.begin(fixtureCandidate, "site-browser-fixture.example.test");
const intent = await intents.read(fixtureCandidate, handoffId);
if (!intent) throw new Error("Fictional relay handoff is unavailable");
const path = "/api/site-browser/" + handoffId;
let taskArn;
const call = (command, bearer = token) => fetch(relayOrigin + path, {
  headers: { origin: appOrigin, authorization: "Bearer " + bearer,
    ...(command ? { "content-type": "application/json" } : {}) },
  method: command ? "POST" : "GET", ...(command ? { body: JSON.stringify(command) } : {}),
  signal: AbortSignal.timeout(15000),
});
async function screen() {
  const frame = await call();
  if (frame.status !== 200 || frame.headers.get("content-type") !== "image/jpeg") {
    await frame.body?.cancel();
    throw new Error("Fictional relay frame unavailable (" + frame.status + ")");
  }
  return createHash("sha256").update(new Uint8Array(await frame.arrayBuffer())).digest("hex");
}
async function send(command) {
  const result = await call(command);
  if (result.status !== 204) {
    await result.body?.cancel();
    throw new Error("Fictional relay command failed (" + result.status + ")");
  }
}
try {
  taskArn = await tasks.launch(intent);
  console.log("Fargate relay fixture task", taskArn.split("/").at(-1));
  for (let i = 0; i < 48; ++i) {
    const current = await intents.read(fixtureCandidate, handoffId);
    if (current?.ownerTaskArn === taskArn && current.ownerRelayFingerprint && current.ownerRelayCertificate) break;
    if (i === 47) throw new Error("Fictional relay task did not register");
    await wait(5000);
  }
  const denied = await call(undefined, "bad.invalid.token");
  if (denied.status !== 401) throw new Error("Private relay accepted an invalid token");
  await send({ kind: "key", key: "Tab" });
  const empty = await screen();
  await send({ kind: "text", text: "Fictional unsaved relay edit" });
  await send({ kind: "key", key: "Tab" });
  const edited = await screen();
  if (edited === empty) throw new Error("Fictional browser frame did not change");
  console.log("Signed-in relay delivered the browser frame and accepted fictional input over mutual TLS");
  if (relayOrigin !== appOrigin) {
    for (let i = 0; i < 15; ++i) {
      const staged = await fetch(appOrigin + path, { headers: { origin: appOrigin,
        authorization: "Bearer " + token }, signal: AbortSignal.timeout(12000) });
      if (staged.status === 200 && staged.headers.get("content-type") === "image/jpeg") {
        const bytes = new Uint8Array(await staged.arrayBuffer());
        const digest = createHash("sha256").update(bytes).digest("hex");
        if (digest !== edited) throw new Error("Staging dashboard frame differs from the private browser");
        console.log("Staging dashboard route returned the edited private browser frame");
        break;
      }
      await staged.body?.cancel();
      if (i === 14) throw new Error("Staging dashboard relay did not become available");
      await wait(4000);
    }
  }
} finally {
  let stopped = false;
  for (let i = 0; i < 36; ++i) {
    if (await tasks.stop(intent, taskArn) === "stopped") { stopped = true; break; }
    await wait(5000);
  }
  if (!stopped) throw new Error("Fictional relay task stop is pending");
  await db.send(new DeleteCommand({ TableName: fixture.RegistryName, Key: { pk: intent.pk, sk: intent.sk },
    ConditionExpression: "candidateId=:candidate AND handoffId=:handoff",
    ExpressionAttributeValues: { ":candidate": fixtureCandidate, ":handoff": handoffId } }));
  ecs.destroy();
  db.destroy();
  console.log("Stopped the fictional relay task and removed its handoff");
}

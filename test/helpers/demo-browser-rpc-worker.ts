import { FixtureBrowserOwnerClient } from "../../src/demo/browser-owner-rpc.js";

const [url, ownerId, sessionId, command, extra] = process.argv.slice(2);
const token = process.env.OPENAPPLY_DEMO_OWNER_TOKEN;
if (!url || !token || !ownerId || !sessionId || !command) throw new Error("Missing browser RPC worker arguments");
const client = new FixtureBrowserOwnerClient(url, token);
if (command === "prepare") {
  const lease = await client.acquireController(ownerId, sessionId);
  try {
    const result = await client.prepare(ownerId, sessionId, lease.token);
    process.stdout.write(JSON.stringify(result));
  } finally { await client.releaseController(ownerId, sessionId, lease.token).catch(() => {}); }
} else if (command === "submit") {
  if (!extra) throw new Error("Attempt ID required");
  const lease = await client.acquireController(ownerId, sessionId);
  try {
    const result = await client.submit(ownerId, sessionId, lease.token, extra);
    process.stdout.write(JSON.stringify(result));
  } finally { await client.releaseController(ownerId, sessionId, lease.token).catch(() => {}); }
} else if (command === "prepare-submit") {
  if (!extra) throw new Error("Attempt ID required");
  const lease = await client.acquireController(ownerId, sessionId);
  try {
    const prepared = await client.prepare(ownerId, sessionId, lease.token);
    if (prepared.kind !== "ready") throw new Error("Fixture application was not ready");
    const receipt = await client.submit(ownerId, sessionId, lease.token, extra);
    process.stdout.write(JSON.stringify({ prepared, receipt }));
  } finally { await client.releaseController(ownerId, sessionId, lease.token).catch(() => {}); }
} else if (command === "crash-after-acquire") {
  // The process exits without releasing its controller lease.
  const lease = await client.acquireController(ownerId, sessionId, 1000);
  process.stdout.write(JSON.stringify(lease));
} else throw new Error("Unknown browser RPC worker command");

import { startFixtureBrowserOwner } from "./browser-owner-rpc.js";

const fixtureBaseUrl = process.env.OPENAPPLY_DEMO_FIXTURE_URL;
const authToken = process.env.OPENAPPLY_DEMO_OWNER_TOKEN;
const handoffAuthToken = process.env.OPENAPPLY_DEMO_HANDOFF_TOKEN;
const ownerId = process.env.OPENAPPLY_DEMO_OWNER_ID;
if (!fixtureBaseUrl || !authToken || !handoffAuthToken || !ownerId)
  throw new Error("Fixture URL, browser owner token, handoff token, and owner ID are required");
const owner = await startFixtureBrowserOwner({ fixtureBaseUrl, authToken, handoffAuthToken, ownerId });
process.stdout.write(`${JSON.stringify({ url: owner.url, mode: "fictional-local-browser-owner" })}\n`);
const stop = async () => { await owner.close(); process.exit(0); };
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });

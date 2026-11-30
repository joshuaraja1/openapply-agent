import type { BrowserContext, Request, Route } from "playwright";
import { assertServiceWorkersBlocked } from "./runtime.js";

export const myGreenhouseSignInUrl = "https://my.greenhouse.io/users/sign_in";
const boardOrigin = "https://job-boards.greenhouse.io";
const authOrigin = "https://my.greenhouse.io";
const boardAssets = "https://job-boards.cdn.greenhouse.io";
const authAssets = "https://job-seekers.cdn.greenhouse.io";
const staticResource = new Set(["script", "stylesheet", "font", "image"]);

function exactPosting(url: string): URL {
  const parsed = new URL(url);
  const post = /^\/[a-z0-9_-]+\/jobs\/(\d+)$/.exec(parsed.pathname);
  if (parsed.origin !== boardOrigin || !post || parsed.username || parsed.password || parsed.hash
    || (parsed.search !== "" && parsed.search !== `?gh_jid=${post[1]}`)) {
    throw new Error("MyGreenhouse draft requires an exact official posting");
  }
  return parsed;
}

/** Apply these rules in the private transport as well as the browser. The only
 * write route admitted here originates from the first-party email sign-in UI. */
export function myGreenhouseDraftRequest(postingUrl: string, request: Pick<Request,
  "url" | "method" | "resourceType">, phase: "sign-in" | "draft"): "page" | "asset" | "sign-in" | undefined {
  const posting = exactPosting(postingUrl);
  let target: URL;
  try { target = new URL(request.url()); }
  catch { return undefined; }
  if (target.username || target.password || target.hash) return undefined;
  const method = request.method();
  const kind = request.resourceType();
  if (phase === "sign-in" && target.href === myGreenhouseSignInUrl) {
    if (method === "GET" && kind === "document") return "page";
    if (method === "POST" && (kind === "xhr" || kind === "fetch" || kind === "document")) return "sign-in";
  }
  if (method !== "GET") return undefined;
  if (phase === "draft" && kind === "document" && target.href === posting.href) return "page";
  if (staticResource.has(kind) && target.origin === (phase === "sign-in" ? authAssets : boardAssets)) return "asset";
  return undefined;
}

/** Private Chromium only. The task's subnet must prohibit direct outbound
 * connections and the authenticated broker must apply the same request policy. */
export async function armMyGreenhouseDraftNetwork(context: BrowserContext, options: {
  postingUrl: string;
  phase(): "sign-in" | "draft";
  assertPrivateTransport(): Promise<void>;
  forward(route: Route, purpose: "page" | "asset" | "sign-in"): Promise<void>;
}) {
  exactPosting(options.postingUrl);
  await options.assertPrivateTransport();
  assertServiceWorkersBlocked(context);
  if (context.pages().length || context.serviceWorkers().length) {
    throw new Error("MyGreenhouse draft requires a fresh Chromium context");
  }
  await context.routeWebSocket("**/*", socket => socket.close({ code: 1008 }));
  await context.route("**/*", async route => {
    const purpose = myGreenhouseDraftRequest(options.postingUrl, route.request(), options.phase());
    if (purpose) await options.forward(route, purpose);
    else await route.abort("blockedbyclient");
  });
}

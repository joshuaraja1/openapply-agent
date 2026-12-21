import type { BrowserContext, Route } from "playwright";
import { assertServiceWorkersBlocked } from "./runtime.js";

import { exactMyGreenhousePosting, myGreenhouseDraftRequest } from "../cloud/mygreenhouse-draft-policy.js";
export { myGreenhouseDraftRequest, myGreenhouseSignInUrl } from "../cloud/mygreenhouse-draft-policy.js";

/** Private Chromium only. The task's subnet must prohibit direct outbound
 * connections and the authenticated broker must apply the same request policy. */
export async function armMyGreenhouseDraftNetwork(context: BrowserContext, options: {
  postingUrl: string;
  phase(): "sign-in" | "draft";
  assertPrivateTransport(): Promise<void>;
  forward(route: Route, purpose: "page" | "asset" | "sign-in"): Promise<void>;
}) {
  exactMyGreenhousePosting(options.postingUrl);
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

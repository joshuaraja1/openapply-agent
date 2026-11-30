export const myGreenhouseSignInUrl = "https://my.greenhouse.io/users/sign_in";
const submitCodeUrl = "https://my.greenhouse.io/users/submit_code";
const boardOrigin = "https://job-boards.greenhouse.io";
const boardAssets = "https://job-boards.cdn.greenhouse.io";
const authAssets = "https://job-seekers.cdn.greenhouse.io";
const staticResource = new Set(["script", "stylesheet", "font", "image"]);

export function exactMyGreenhousePosting(url: string): URL {
  const parsed = new URL(url);
  const post = /^\/[a-z0-9_-]+\/jobs\/(\d+)$/.exec(parsed.pathname);
  if (parsed.origin !== boardOrigin || !post || parsed.username || parsed.password || parsed.hash
    || (parsed.search !== "" && parsed.search !== `?gh_jid=${post[1]}`)) {
    throw new Error("MyGreenhouse draft requires an exact official posting");
  }
  return parsed;
}

/** Apply these rules in the private transport as well as the browser. Writes
 * are limited to requesting or verifying a first-party email code. */
export function myGreenhouseDraftRequest(postingUrl: string, request: {
  url(): string; method(): string; resourceType(): string;
}, phase: "sign-in" | "draft"): "page" | "asset" | "sign-in" | undefined {
  const posting = exactMyGreenhousePosting(postingUrl);
  let target: URL;
  try { target = new URL(request.url()); }
  catch { return undefined; }
  if (target.username || target.password || target.hash) return undefined;
  const method = request.method();
  const kind = request.resourceType();
  if (phase === "sign-in") {
    if (target.href === myGreenhouseSignInUrl && method === "GET" && kind === "document") return "page";
    if ((target.href === myGreenhouseSignInUrl || target.href === submitCodeUrl)
      && method === "POST" && (kind === "xhr" || kind === "fetch" || kind === "document")) return "sign-in";
  }
  if (method !== "GET") return undefined;
  if (phase === "draft" && kind === "document" && target.href === posting.href) return "page";
  if (staticResource.has(kind) && target.origin === (phase === "sign-in" ? authAssets : boardAssets)) return "asset";
  return undefined;
}

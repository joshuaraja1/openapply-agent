import type { BrowserContext } from "playwright";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { AgentBrowser, type BrowserSnapshot } from "../browser/actions.js";
import { assertServiceWorkersBlocked, launchBrowser } from "../browser/runtime.js";
import { decodeHostedHandoff, encodeHostedHandoff, type HostedHandoffState }
  from "./hosted-handoff-state.js";
import type { OfficialJobIdentity } from "./durable-journal.js";

export interface ReadOnlyHandoffReviewInput {
  state: HostedHandoffState;
  expected: { candidateId: string; runId: string; job: OfficialJobIdentity; employerHost: string };
  privateBrowserDirectory: string;
  now?: Date;
}

/** Reopen a lease-scoped handoff only to inspect the fresh employer form. The
 * browser is closed before returning. Approved text edits may be restored
 * for inspection. This never authorizes submission. */
export async function inspectReadOnlyHandoff(input: ReadOnlyHandoffReviewInput,
  launch: typeof launchBrowser = launchBrowser): Promise<BrowserSnapshot> {
  // This fixture-only check cannot be promoted to a public employer site by
  // passing a different URL. Playwright routes do not cover every browser
  // transport; live review needs the task-bound no-public-route network gate
  // and a reviewed outbound HTTPS read proxy.
  if (!input.expected.employerHost.toLowerCase().endsWith(".test")) {
    throw new Error("Read-only handoff is synthetic-only until network egress is enforced");
  }
  if (!isAbsolute(input.privateBrowserDirectory)) {
    throw new Error("Read-only handoff requires a private absolute browser path");
  }
  try {
    await lstat(input.privateBrowserDirectory);
    throw new Error("Read-only handoff requires a new browser profile");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const encoded = encodeHostedHandoff(input.state);
  let state: HostedHandoffState;
  try { state = decodeHostedHandoff(encoded, input.expected, input.now); }
  finally { encoded.fill(0); }
  if (state.browserState.origins.some(item =>
    (item as { localStorage: unknown[] }).localStorage.length > 0)) {
    throw new Error("Static handoff review cannot restore script-dependent local storage");
  }
  const origin = `https://${input.expected.employerHost.toLowerCase()}`;
  const runtime = await launch({ profileDirectory: input.privateBrowserDirectory,
    headless: true, serviceWorkers: "block", javaScriptEnabled: false });
  try {
    const context = runtime.context;
    assertServiceWorkersBlocked(context);
    // Verify the actual context, not merely the requested launch option. A
    // custom launcher that ignores javaScriptEnabled must fail before it sees
    // an employer cookie or page. WebRTC ICE/STUN bypasses Playwright routes.
    const probe = await context.newPage();
    try {
      await probe.setContent("<script>document.documentElement.dataset.openapplyJs='on'</script>");
      if (await probe.locator("html").getAttribute("data-openapply-js") === "on") {
        throw new Error("Read-only handoff requires page JavaScript to be disabled");
      }
    } finally { await probe.close(); }
    // A previous tenant's profile must never be reused, even if Chromium had
    // no page open when this task started.
    const existing = await context.storageState({ indexedDB: true });
    if (existing.cookies.length || existing.origins.length) {
      throw new Error("Read-only handoff requires an empty browser profile");
    }
    const browser = new AgentBrowser(context, new Set([input.expected.employerHost.toLowerCase()]));
    await browser.armReadOnlyFrameActions();
    let documentOpened = false;
    let blockedActiveRequest = 0;
    await context.route("**/*", async route => {
      const request = route.request();
      let target: URL;
      try { target = new URL(request.url()); }
      catch { await route.abort("blockedbyclient"); return; }
      if (target.origin !== origin || target.username || target.password) {
        await route.abort("blockedbyclient"); return;
      }
      if (request.isNavigationRequest()) {
        if (documentOpened || request.resourceType() !== "document" || target.href !== state.formUrl) {
          blockedActiveRequest++;
          await route.abort("blockedbyclient"); return;
        }
        documentOpened = true;
      } else if (!["stylesheet", "image", "font", "script"].includes(request.resourceType())) {
        // Same-host fetch/XHR GETs can mutate employer state despite their HTTP
        // method. Reopening a handoff never needs them to authorize a review.
        blockedActiveRequest++;
        await route.abort("blockedbyclient"); return;
      }
      await route.fallback();
    });
    await context.addCookies(state.browserState.cookies as Parameters<BrowserContext["addCookies"]>[0]);
    let snapshot = await browser.navigate(state.formUrl);
    browser.assertReadOnlyManualReview();
    if (blockedActiveRequest || snapshot.url !== state.formUrl
      || new URL(snapshot.url).origin !== origin) {
      throw new Error("Handoff employer form changed on reopen");
    }
    const edits = state.textEdits ?? [];
    if (edits.length && snapshot.formManifestHash !== state.formManifestHash) {
      throw new Error("Handoff form no longer matches the approved edits");
    }
    for (const edit of edits) {
      const matches = snapshot.controls.filter(control =>
        control.reviewContext?.htmlName === edit.htmlName);
      const target = matches[0];
      if (matches.length !== 1 || !target
        || !(target.tag === "textarea" || (target.tag === "input" && target.type === "text"))) {
        throw new Error("Handoff edit target is missing or unsafe");
      }
      snapshot = await browser.act(target.ref, "fill", edit.value);
      browser.assertReadOnlyManualReview();
      if (blockedActiveRequest || snapshot.url !== state.formUrl
        || snapshot.formManifestHash !== state.formManifestHash) {
        throw new Error("Handoff form changed while restoring an edit");
      }
    }
    return snapshot;
  } finally { await runtime.close(); }
}

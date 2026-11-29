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
 * browser is closed before returning. Nothing here preserves unsent DOM edits,
 * authorizes a form action, or produces submission evidence. */
export async function inspectReadOnlyHandoff(input: ReadOnlyHandoffReviewInput,
  launch: typeof launchBrowser = launchBrowser): Promise<BrowserSnapshot> {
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
  const origin = `https://${input.expected.employerHost.toLowerCase()}`;
  const runtime = await launch({ profileDirectory: input.privateBrowserDirectory,
    headless: true, serviceWorkers: "block" });
  try {
    const context = runtime.context;
    assertServiceWorkersBlocked(context);
    // A previous tenant's profile must never be reused, even if Chromium had
    // no page open when this task started.
    const existing = await context.storageState({ indexedDB: true });
    if (existing.cookies.length || existing.origins.length) {
      throw new Error("Read-only handoff requires an empty browser profile");
    }
    const browser = new AgentBrowser(context, new Set([input.expected.employerHost.toLowerCase()]));
    await browser.armReadOnlyFrameActions();
    await context.route("**/*", async route => {
      let target: URL;
      try { target = new URL(route.request().url()); }
      catch { await route.abort("blockedbyclient"); return; }
      if (target.origin !== origin || target.username || target.password) {
        await route.abort("blockedbyclient"); return;
      }
      await route.fallback();
    });
    await context.addCookies(state.browserState.cookies as Parameters<BrowserContext["addCookies"]>[0]);
    const entries = (state.browserState.origins[0] as {
      origin: string; localStorage: Array<{ name: string; value: string }>;
    } | undefined)?.localStorage ?? [];
    if (entries.length) {
      await context.addInitScript(({ expectedOrigin, values }) => {
        if (location.origin !== expectedOrigin) return;
        for (const value of values) localStorage.setItem(value.name, value.value);
      }, { expectedOrigin: origin, values: entries });
    }
    const snapshot = await browser.navigate(state.formUrl);
    browser.assertReadOnlyManualReview();
    if (snapshot.url !== state.formUrl || new URL(snapshot.url).origin !== origin) {
      throw new Error("Handoff employer form changed on reopen");
    }
    return snapshot;
  } finally { await runtime.close(); }
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { launchBrowser } from "../src/browser/runtime.js";
import { inspectReadOnlyHandoff } from "../src/cloud/read-only-handoff-review.js";
import type { HostedHandoffState } from "../src/cloud/hosted-handoff-state.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123" };
const formUrl = "https://jobs.example.test/review/123";

function state(now = new Date()): HostedHandoffState {
  return { version: 1, candidateId, runId, job, formUrl,
    resumeSha256: "a".repeat(64), capturedAt: now.toISOString(),
    blockerCodes: ["unknown-required-field"], browserState: {
      cookies: [{ name: "session", value: "private", domain: "jobs.example.test", path: "/",
        expires: -1, httpOnly: false, secure: true, sameSite: "Lax" }],
      origins: [{ origin: "https://jobs.example.test", localStorage: [
        { name: "draft", value: "private" },
      ] }],
    } };
}

const expected = { candidateId, runId, job, employerHost: "jobs.example.test" };

describe.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")("read-only hosted handoff reopen", () => {
  it("reopens one exact host with restored state and no cross-host fetch", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-reopen-"));
    let foreignRequests = 0;
    let foreignFailures = 0;
    let closed = false;
    try {
      const snapshot = await inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "browser") }, async options => {
        const runtime = await launchBrowser(options);
        runtime.context.on("requestfailed", request => {
          if (request.url().startsWith("https://evil.example.test/")) foreignFailures++;
        });
        await runtime.context.route("https://evil.example.test/**", async route => {
          foreignRequests++;
          await route.fulfill({ body: "leaked" });
        });
        await runtime.context.route("https://jobs.example.test/**", route => route.fulfill({
          contentType: "text/html", body: `<!doctype html><title>Exact job</title>
            <h1>Exact job</h1><p id="restored"></p><input aria-label="Answer" value="pending">
            <img src="https://evil.example.test/pixel">
            <script>document.getElementById('restored').textContent =
              document.cookie.includes('session=private') && localStorage.getItem('draft') === 'private'
                ? 'state restored' : 'state missing';</script>`,
        }));
        return { context: runtime.context, async close() {
          closed = true;
          await runtime.close();
        } };
      });
      expect(snapshot.url).toBe(formUrl);
      expect(snapshot.visibleText).toContain("state restored");
      expect(foreignRequests).toBe(0);
      expect(foreignFailures).toBe(1);
      expect(closed).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects stale or mismatched state before launching Chromium", async () => {
    const old = state(new Date("2026-11-20T00:00:00Z"));
    let launched = false;
    await expect(inspectReadOnlyHandoff({ state: old, expected,
      privateBrowserDirectory: "/tmp/unused", now: new Date("2026-11-29T00:00:00Z") },
    async options => { launched = true; return launchBrowser(options); })).rejects.toThrow();
    await expect(inspectReadOnlyHandoff({ state: state(),
      expected: { ...expected, candidateId: runId }, privateBrowserDirectory: "/tmp/unused" },
    async options => { launched = true; return launchBrowser(options); })).rejects.toThrow();
    expect(launched).toBe(false);
  });

  it("stops review when the reopened page attempts a script POST", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-write-"));
    let posted = 0;
    try {
      await expect(inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "browser") }, async options => {
        const runtime = await launchBrowser(options);
        await runtime.context.route("https://jobs.example.test/**", route => {
          if (route.request().method() === "POST") posted++;
          return route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Exact job</title>
            <h1>Exact job</h1><script>fetch('/write', { method: 'POST' }).catch(() => {})</script>` });
        });
        return runtime;
      })).rejects.toThrow("Handoff employer form changed");
      expect(posted).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("does not treat a same-host script GET as a safe static resource", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-get-"));
    let fetched = 0;
    try {
      await expect(inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "browser") }, async options => {
        const runtime = await launchBrowser(options);
        await runtime.context.route("https://jobs.example.test/**", route => {
          if (route.request().url().endsWith("/write-by-get")) fetched++;
          return route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Exact job</title>
            <h1>Exact job</h1><script>fetch('/write-by-get').catch(() => {})</script>` });
        });
        return runtime;
      })).rejects.toThrow("Handoff employer form changed");
      expect(fetched).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("rejects a profile that already contains another session", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-dirty-"));
    const profileDirectory = join(root, "browser");
    try {
      const runtime = await launchBrowser({ profileDirectory, headless: true,
        serviceWorkers: "block" });
      await runtime.context.addCookies([{ name: "other", value: "tenant",
        url: "https://jobs.example.test/", secure: true }]);
      await expect(inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "new-browser") }, async () => runtime))
        .rejects.toThrow("empty browser profile");
      await expect(inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: root })).rejects.toThrow("new browser profile");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

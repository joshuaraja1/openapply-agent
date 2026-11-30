import { generateKeyPairSync } from "node:crypto";
import { captureHostedSiteOwner } from "../src/browser/hosted-site-owner-capture.js";
import type { SiteConnectIntent } from "../src/cloud/aws-site-connect-intent.js";
import { verifySiteCaptureProof } from "../src/cloud/site-capture-attestation.js";
import { AgentBrowser } from "../src/browser/actions.js";
import { captureApprovedHandoffTextEdits } from "../src/cloud/handoff-text-edits.js";
import { mkdtemp, rm } from "node:fs/promises";
import { createSocket } from "node:dgram";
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
      origins: [{ origin: "https://jobs.example.test", localStorage: [] }],
    } };
}

const expected = { candidateId, runId, job, employerHost: "jobs.example.test" };

describe.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")("read-only hosted handoff reopen", () => {
  it("reopens one exact host with restored state and no cross-host fetch", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-reopen-"));
    let foreignRequests = 0;
    let foreignFailures = 0;
    let sessionCookieSeen = false;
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
        await runtime.context.route("https://jobs.example.test/**", route => {
          sessionCookieSeen = route.request().headers().cookie?.includes("session=private") ?? false;
          return route.fulfill({
          contentType: "text/html", body: `<!doctype html><title>Exact job</title>
            <h1>Exact job</h1><input aria-label="Answer" value="pending">
            <img src="https://evil.example.test/pixel">`,
          });
        });
        return { context: runtime.context, async close() {
          closed = true;
          await runtime.close();
        } };
      });
      expect(snapshot.url).toBe(formUrl);
      expect(snapshot.visibleText).toContain("Exact job");
      expect(sessionCookieSeen).toBe(true);
      expect(foreignRequests).toBe(0);
      expect(foreignFailures).toBe(1);
      expect(closed).toBe(true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("restores approved unsaved text only to an unchanged read-only form", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-edits-"));
    let changed = false;
    const seenCookies: Array<string | undefined> = [];
    const launch: typeof launchBrowser = async options => {
      const runtime = await launchBrowser(options);
      await runtime.context.route(formUrl, route => {
        seenCookies.push(route.request().headers().cookie);
        return route.fulfill({
          contentType: "text/html",
          body: `<label>Answer <textarea name="answer" ${changed ? "required" : ""}></textarea></label>`,
        });
      });
      return runtime;
    };
    try {
      const owner = await launch({ profileDirectory: join(root, "owner"),
        headless: true, serviceWorkers: "block" });
      let checkpoint: HostedHandoffState;
      try {
        await owner.context.addCookies([{ name: "session", value: "fictional-owner",
          url: formUrl, secure: true, httpOnly: true, sameSite: "Lax" }]);
        const browser = new AgentBrowser(owner.context, new Set([expected.employerHost]));
        const baseline = await browser.navigate(formUrl);
        const answer = baseline.controls.find(control => control.reviewContext?.htmlName === "answer");
        if (!answer) throw new Error("Fixture answer field is missing");
        const edited = await browser.act(answer.ref, "fill", "Fictional unsaved answer");
        expect(captureApprovedHandoffTextEdits(baseline, edited, []).textEdits).toEqual([]);
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        const handoffId = "00000000-0000-4000-8000-000000000003";
        const createdAtEpoch = Math.floor(Date.now() / 1000);
        const scope = { candidateId, handoffId, siteHost: expected.employerHost,
          ownerTaskArn: "arn:aws:ecs:us-east-1:123456789012:task/fixture/abc123",
          capturePublicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
          captureNonce: "1".repeat(64),
        };
        const intent: SiteConnectIntent = { ...scope,
          pk: `CANDIDATE#${candidateId}`, sk: `CONNECT#${handoffId}`, state: "consented",
          createdAtEpoch, expiresAtEpoch: createdAtEpoch + 600,
          ttlEpoch: createdAtEpoch + 86400,
        };
        const captureInput = {
          owner: scope, privateKey, requireConsentedOwner: async () => intent,
          context: owner.context, browser, draft: { baseline, approvedNames: ["answer"],
            expectedFormUrl: formUrl, binding: { runId, job, resumeSha256: "a".repeat(64) } },
        };
        let consentChecks = 0;
        await expect(captureHostedSiteOwner({ ...captureInput, requireConsentedOwner: async () =>
          ++consentChecks === 1 ? intent : { ...intent, ownerTaskArn: intent.ownerTaskArn + "changed" },
        })).rejects.toThrow("consent is unavailable");
        const { draftCheckpoint, siteCapture } = await captureHostedSiteOwner(captureInput);
        expect(siteCapture.browserState).toEqual(draftCheckpoint.browserState);
        expect(() => verifySiteCaptureProof(siteCapture, { candidateId, handoffId, siteHost: intent.siteHost,
          taskArn: scope.ownerTaskArn, publicKey: scope.capturePublicKey, nonce: scope.captureNonce,
        })).not.toThrow();
        checkpoint = draftCheckpoint;
      } finally { await owner.close(); }
      const restored = await inspectReadOnlyHandoff({ state: checkpoint, expected,
        privateBrowserDirectory: join(root, "replacement") }, launch);
      expect(restored.controls.find(field => field.reviewContext?.htmlName === "answer")?.value)
        .toBe("Fictional unsaved answer");
      expect(seenCookies).toEqual(["session=fictional-owner", "session=fictional-owner"]);
      changed = true;
      await expect(inspectReadOnlyHandoff({ state: checkpoint, expected,
        privateBrowserDirectory: join(root, "changed") }, launch)).rejects.toThrow("no longer matches");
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
    await expect(inspectReadOnlyHandoff({ state: state(),
      expected: { ...expected, employerHost: "boards.greenhouse.io" },
      privateBrowserDirectory: "/tmp/unused" },
    async options => { launched = true; return launchBrowser(options); }))
      .rejects.toThrow("synthetic-only");
    expect(launched).toBe(false);
    await expect(inspectReadOnlyHandoff({ state: { ...state(), browserState: {
      ...state().browserState, origins: [{ origin: "https://jobs.example.test",
        localStorage: [{ name: "draft", value: "private" }] }],
    } }, expected, privateBrowserDirectory: "/tmp/unused" },
    async options => { launched = true; return launchBrowser(options); }))
      .rejects.toThrow("script-dependent local storage");
    expect(launched).toBe(false);
  });

  it("does not execute page-script POST or same-host fetch GET", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-write-"));
    let posted = 0;
    try {
      const snapshot = await inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "browser") }, async options => {
        const runtime = await launchBrowser(options);
        await runtime.context.route("https://jobs.example.test/**", route => {
          if (route.request().method() === "POST") posted++;
          return route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Exact job</title>
            <h1>Exact job</h1><script>fetch('/write', { method: 'POST' }).catch(() => {});
            fetch('/write-by-get').catch(() => {})</script>` });
        });
        return runtime;
      });
      expect(snapshot.url).toBe(formUrl);
      expect(posted).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("does not run a same-host script GET", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-get-"));
    let fetched = 0;
    try {
      const snapshot = await inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "browser") }, async options => {
        const runtime = await launchBrowser(options);
        await runtime.context.route("https://jobs.example.test/**", route => {
          if (route.request().url().endsWith("/write-by-get")) fetched++;
          return route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Exact job</title>
            <h1>Exact job</h1><script>fetch('/write-by-get').catch(() => {})</script>` });
        });
        return runtime;
      });
      expect(snapshot.url).toBe(formUrl);
      expect(fetched).toBe(0);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("blocks the WebRTC STUN UDP path that bypasses Playwright routes", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-rtc-"));
    const udp = createSocket("udp4");
    await new Promise<void>(resolve => udp.bind(0, "127.0.0.1", resolve));
    let packets = 0;
    udp.on("message", () => { packets++; });
    const port = (udp.address() as { port: number }).port;
    const html = `<!doctype html><title>Exact job</title><h1>Exact job</h1>
      <script>window.pc = new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${port}'}]});
      pc.createDataChannel('probe'); pc.createOffer().then(offer => pc.setLocalDescription(offer));</script>`;
    try {
      // Reproduce the bypass in a normal browser. No Playwright HTTP route sees
      // the ICE/STUN UDP packet.
      const baseline = await launchBrowser({ profileDirectory: join(root, "baseline"),
        headless: true, serviceWorkers: "block" });
      try {
        await baseline.context.route("https://jobs.example.test/**", route =>
          route.fulfill({ contentType: "text/html", body: html }));
        const page = await baseline.context.newPage();
        await page.goto(formUrl);
        await expect.poll(() => packets, { timeout: 5_000 }).toBeGreaterThan(0);
      } finally { await baseline.close(); }

      packets = 0;
      await expect(inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "ignored-flag") }, async options => {
        const runtime = await launchBrowser({ ...options, javaScriptEnabled: true });
        await runtime.context.route("https://jobs.example.test/**", route =>
          route.fulfill({ contentType: "text/html", body: html }));
        return runtime;
      })).rejects.toThrow("page JavaScript to be disabled");
      expect(packets).toBe(0);

      const snapshot = await inspectReadOnlyHandoff({ state: state(), expected,
        privateBrowserDirectory: join(root, "guarded") }, async options => {
        expect(options.javaScriptEnabled).toBe(false);
        const runtime = await launchBrowser(options);
        await runtime.context.route("https://jobs.example.test/**", route =>
          route.fulfill({ contentType: "text/html", body: html }));
        return runtime;
      });
      expect(snapshot.url).toBe(formUrl);
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(packets).toBe(0);
    } finally {
      udp.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("rejects a profile that already contains another session", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-handoff-dirty-"));
    const profileDirectory = join(root, "browser");
    try {
      const runtime = await launchBrowser({ profileDirectory, headless: true,
        serviceWorkers: "block", javaScriptEnabled: false });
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

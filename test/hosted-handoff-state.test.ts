import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { decodeHostedHandoff, encodeHostedHandoff, type HostedHandoffState }
  from "../src/cloud/hosted-handoff-state.js";
import { HostedSubmissionBlocked } from "../src/cloud/hosted-submission-blocked.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const job = { provider: "greenhouse", employerId: "example", requisitionId: "123" };
const capturedAt = "2026-11-28T04:00:00.000Z";
const state: HostedHandoffState = { version: 1, candidateId, runId, job,
  formUrl: "https://jobs.example.com/apply/123", resumeSha256: "a".repeat(64),
  capturedAt, blockerCodes: ["unknown-required-field"], browserState: {
    cookies: [{ name: "session", value: "private", domain: "jobs.example.com", path: "/",
      expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
    origins: [{ origin: "https://jobs.example.com", localStorage: [] }],
  } };
const expected = { candidateId, runId, job, employerHost: "jobs.example.com" };

describe("hosted handoff checkpoint", () => {
  it("round trips an exact job seeker, run, employer and age", () => {
    const bytes = encodeHostedHandoff(state);
    expect(decodeHostedHandoff(bytes, expected, new Date("2026-11-28T04:01:00Z")))
      .toEqual(state);
    bytes.fill(0);
  });
  it("rejects another job, tenant, employer, stale session and cross-host cookies", () => {
    const bytes = encodeHostedHandoff(state);
    expect(() => decodeHostedHandoff(bytes, { ...expected, candidateId: runId })).toThrow();
    expect(() => decodeHostedHandoff(bytes, { ...expected, job: { ...job, requisitionId: "other" } })).toThrow();
    expect(() => decodeHostedHandoff(bytes, { ...expected, employerHost: "evil.example" })).toThrow();
    expect(() => decodeHostedHandoff(bytes, expected, new Date("2026-11-30T04:00:00Z"))).toThrow();
    expect(() => encodeHostedHandoff({ ...state, browserState: { ...state.browserState,
      cookies: [{ name: "x", value: "y", domain: "evil.example" }] } })).toThrow();
    bytes.fill(0);
  });
  it("does not mistake a paused DOM edit for saved browser state", () => {
    const manuallyEditedAnswer = "Human reviewed answer that is not yet approved";
    const bytes = encodeHostedHandoff(state);
    const restored = decodeHostedHandoff(bytes, expected,
      new Date("2026-11-28T04:01:00Z"));
    // Playwright storageState contains cookies and localStorage, not form DOM.
    // A retry must use a new approved answer and inspect a fresh form.
    expect(JSON.stringify(restored)).not.toContain(manuallyEditedAnswer);
    expect(restored.blockerCodes).toContain("unknown-required-field");
    bytes.fill(0);
  });
  it("rejects cookie URL overrides and unexpected origin storage before restoration", () => {
    const cookie = state.browserState.cookies[0] as Record<string, unknown>;
    for (const change of [
      { url: "https://evil.example/" },
      { partitionKey: "https://evil.example" },
      { path: "relative" },
      { secure: "true" },
      { secure: false },
      { domain: ".jobs.example.com" },
    ]) {
      expect(() => encodeHostedHandoff({ ...state, browserState: {
        ...state.browserState, cookies: [{ ...cookie, ...change }],
      } })).toThrow();
    }
    const poisoned = Buffer.from(JSON.stringify({ ...state, browserState: {
      ...state.browserState, cookies: [{ ...cookie, url: "https://evil.example/" }],
    } }), "utf8");
    expect(() => decodeHostedHandoff(poisoned, expected,
      new Date("2026-11-28T04:01:00Z"))).toThrow();
    poisoned.fill(0);
    expect(() => encodeHostedHandoff({ ...state, browserState: {
      ...state.browserState, origins: [{ origin: "https://jobs.example.com/path", localStorage: [] }],
    } })).toThrow();
    expect(() => encodeHostedHandoff({ ...state, browserState: {
      ...state.browserState, origins: [
        { origin: "https://jobs.example.com", localStorage: [] },
        { origin: "https://jobs.example.com", localStorage: [] },
      ],
    } })).toThrow();
    expect(() => encodeHostedHandoff({ ...state, browserState: {
      ...state.browserState, origins: [{ origin: "https://jobs.example.com",
        localStorage: [{ name: "answer", value: "yes", url: "https://evil.example" }] }],
    } })).toThrow();
    expect(() => encodeHostedHandoff({ ...state, browserState: {
      ...state.browserState, origins: [{ origin: "https://jobs.example.com",
        localStorage: [{ name: "answer", value: "yes" }, { name: "answer", value: "no" }] }],
    } })).toThrow();
  });
  it("logs only a generic blocked error, with bounded codes", () => {
    const error = new HostedSubmissionBlocked({ blockerCodes: ["unknown-required-field"],
      formUrl: state.formUrl, browserState: Buffer.from("{}"),
      resumeSha256: state.resumeSha256, job });
    expect(error.message).not.toContain("jobs.example.com");
    expect(error.blockerCodes).toEqual(["unknown-required-field"]);
    expect(() => new HostedSubmissionBlocked({ ...error.details,
      blockerCodes: ["private question text!"] })).toThrow();
  });
});

describe.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")("Playwright handoff state", () => {
  it("accepts the browser's real same-host cookie shape", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: "session", value: "private",
        url: "https://jobs.example.com/", secure: true, sameSite: "Lax" }]);
      const browserState = await context.storageState();
      const bytes = encodeHostedHandoff({ ...state, browserState });
      expect(decodeHostedHandoff(bytes, expected,
        new Date("2026-11-28T04:01:00Z")).browserState).toEqual(browserState);
      bytes.fill(0);
      await context.close();
    } finally { await browser.close(); }
  });
  it("rejects a Chromium domain cookie and an insecure cookie", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      for (const cookie of [
        { name: "domain", value: "private", domain: ".jobs.example.com", path: "/",
          secure: true, sameSite: "Lax" as const },
        { name: "insecure", value: "private", domain: "jobs.example.com", path: "/",
          secure: false, sameSite: "Lax" as const },
      ]) {
        await context.clearCookies();
        await context.addCookies([cookie]);
        const browserState = await context.storageState();
        expect(() => encodeHostedHandoff({ ...state, browserState })).toThrow();
      }
      await context.close();
    } finally { await browser.close(); }
  });
});

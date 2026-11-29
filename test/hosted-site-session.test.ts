import { describe, expect, it } from "vitest";
import {
  canonicalSiteHost, decodeHostedSiteSession, encodeHostedSiteSession,
  type HostedSiteSession,
} from "../src/cloud/hosted-site-session.js";

const candidateId = "a0000000-0000-4000-8000-000000000001";
const artifactId = "b0000000-0000-4000-8000-000000000002";
const siteHost = "job-boards.greenhouse.io";
const now = new Date("2026-11-29T12:00:00.000Z");
const expected = { candidateId, artifactId, siteHost };

function fixture(): HostedSiteSession {
  return { version: 1, candidateId, artifactId, siteHost,
    capturedAt: now.toISOString(), expiresAt: "2026-12-06T12:00:00.000Z",
    browserState: { cookies: [{ name: "session", value: "private-value", domain: siteHost,
      path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] } };
}

describe("hosted site session boundary", () => {
  it("round trips a bounded exact-host session and expires it", () => {
    const bytes = encodeHostedSiteSession(fixture(), expected, now);
    expect(bytes.toString()).toContain("private-value"); // plaintext must go into the vault only
    expect(decodeHostedSiteSession(bytes, expected, now)).toMatchObject(expected);
    expect(() => decodeHostedSiteSession(bytes, expected,
      new Date("2026-12-06T12:00:00.000Z"))).toThrow("expired");
    bytes.fill(0);
  });

  it("rejects foreign tenant, artifact, host, broad cookies and extra fields", () => {
    const variants: HostedSiteSession[] = [
      { ...fixture(), candidateId: artifactId },
      { ...fixture(), artifactId: candidateId },
      { ...fixture(), siteHost: "evil.example" },
      { ...fixture(), browserState: { cookies: [{ ...fixture().browserState.cookies[0] as object,
        domain: ".greenhouse.io" }], origins: [] } },
      { ...fixture(), browserState: { cookies: fixture().browserState.cookies,
        origins: [{ origin: "https://evil.example", localStorage: [] }] } },
      { ...fixture(), password: "should-not-be-here" } as HostedSiteSession,
    ];
    for (const variant of variants) {
      expect(() => encodeHostedSiteSession(variant, expected, now)).toThrow();
    }
  });

  it("rejects internal and malformed site hosts", () => {
    for (const host of ["localhost", "127.0.0.1", "169.254.169.254", "host.internal",
      "example.local", "A.example.com", "-bad.example.com", "bad..example.com"]) {
      expect(() => canonicalSiteHost(host)).toThrow();
    }
  });

  it("rejects stale, future, overly long and oversized captures", () => {
    const stale = { ...fixture(), capturedAt: "2026-11-29T11:58:00.000Z" };
    expect(() => encodeHostedSiteSession(stale, expected, now)).toThrow("lifetime");
    const future = { ...fixture(), capturedAt: "2026-11-29T12:01:00.000Z" };
    expect(() => encodeHostedSiteSession(future, expected, now)).toThrow("lifetime");
    const long = { ...fixture(), expiresAt: "2027-01-01T12:00:00.000Z" };
    expect(() => encodeHostedSiteSession(long, expected, now)).toThrow("lifetime");
    const huge = fixture();
    huge.browserState.cookies = [{ ...huge.browserState.cookies[0] as object,
      value: "a".repeat(132_000) }];
    expect(() => encodeHostedSiteSession(huge, expected, now)).toThrow("oversized");
  });
});

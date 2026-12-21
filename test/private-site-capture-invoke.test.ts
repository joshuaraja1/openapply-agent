import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { decodePrivateSiteCaptureInvoke, savePrivateSiteCaptureInvoke }
  from "../src/cloud/private-site-capture-invoke.js";
import { siteCaptureMessage } from "../src/cloud/site-capture-attestation.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const handoffId = "00000000-0000-4000-8000-000000000002";
const siteHost = "jobs.example.com";
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task/reviewed/abc123";
const capturedAt = "2026-11-29T15:04:00.000Z";
const now = new Date(capturedAt);
const nonce = "a".repeat(64);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const capturePublicKey = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const browserState = { cookies: [{ name: "session", value: "synthetic",
  domain: siteHost, path: "/", expires: -1, httpOnly: true, secure: true,
  sameSite: "Lax" }], origins: [] };

function event(changes: Record<string, unknown> = {}) {
  const signature = sign(null, siteCaptureMessage({ candidateId, handoffId,
    siteHost, taskArn, capturedAt, browserState, nonce }), privateKey).toString("base64url");
  return { payloadBase64: Buffer.from(JSON.stringify({ candidateId, handoffId,
    siteHost, taskArn, capturedAt, signature, browserState, ...changes }), "utf8")
    .toString("base64url") };
}

function ports() {
  const intents = { requireConsented: vi.fn(async () => ({ ownerTaskArn: taskArn,
    capturePublicKey, captureNonce: nonce })),
  reserveSave: vi.fn(async () => {}), requireSaving: vi.fn(async () => {}),
  markSaved: vi.fn(async () => {}), abortSave: vi.fn(async () => {}) };
  const registry = { read: vi.fn(async () => null),
    activateFirst: vi.fn(async () => {}), activateAfterPurge: vi.fn(async () => {}) };
  const vault = { putSiteSession: vi.fn(async () => {}),
    deleteSiteSession: vi.fn(async () => {}) };
  return { intents, registry, vault, assertCandidateActive: vi.fn(async () => {}),
    stopOwner: vi.fn(async () => {}) };
}

describe("private site capture invocation", () => {
  it("decodes only a shallow, canonical, bounded envelope", () => {
    expect(decodePrivateSiteCaptureInvoke(event())).toMatchObject({
      candidateId, handoffId, siteHost, capture: { taskArn, capturedAt } });
    expect(() => decodePrivateSiteCaptureInvoke({ ...event(), extra: "x" })).toThrow("envelope");
    expect(() => decodePrivateSiteCaptureInvoke({ payloadBase64: "A".repeat(175_000) }))
      .toThrow("oversized");
    expect(() => decodePrivateSiteCaptureInvoke({ payloadBase64: "Zm8=" }))
      .toThrow("invalid");
    expect(() => decodePrivateSiteCaptureInvoke({ payloadBase64: Buffer.from("not json")
      .toString("base64url") })).toThrow();
    let nested: unknown = "leaf";
    for (let index = 0; index < 30; index++) nested = { next: nested };
    expect(() => decodePrivateSiteCaptureInvoke(event({
      browserState: { cookies: [nested], origins: [] },
    }))).toThrow("oversized");
  });

  it("saves only an exact signed task capture after consent", async () => {
    const value = ports();
    const result = await savePrivateSiteCaptureInvoke(event(), value as never, () => now);
    expect(result).toEqual({ state: "saved", expiresAt: "2026-12-29T15:04:00.000Z" });
    expect(value.intents.requireConsented).toHaveBeenCalledWith(candidateId, handoffId,
      siteHost, Math.floor(now.getTime() / 1000));
    expect(value.vault.putSiteSession).toHaveBeenCalledTimes(1);
    expect(value.stopOwner).toHaveBeenCalledWith(candidateId, taskArn);
  });

  it("rejects wrong task or changed signed state before any vault upload", async () => {
    const wrongTask = ports();
    await expect(savePrivateSiteCaptureInvoke(event({ taskArn: taskArn + "other" }),
      wrongTask as never, () => now)).rejects.toThrow("binding changed");
    expect(wrongTask.vault.putSiteSession).not.toHaveBeenCalled();
    const changedState = ports();
    await expect(savePrivateSiteCaptureInvoke(event({ browserState: { cookies: [], origins: [] } }),
      changedState as never, () => now)).rejects.toThrow("proof is invalid");
    expect(changedState.vault.putSiteSession).not.toHaveBeenCalled();
  });
});

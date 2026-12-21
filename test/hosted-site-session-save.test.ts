import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { saveHostedSiteSession } from "../src/hosted/hosted-site-session-save.js";
import { siteCaptureMessage } from "../src/cloud/site-capture-attestation.js";
import { decodeHostedSiteSession, siteSessionHandoff } from "../src/cloud/hosted-site-session.js";
import type { HostedHandoffState } from "../src/cloud/hosted-handoff-state.js";
import type { DynamoSiteConnectIntents } from "../src/cloud/aws-site-connect-intent.js";
import type { DynamoHostedSiteSessionRegistry } from "../src/cloud/aws-hosted-site-session-registry.js";
import type { CandidateVault } from "../src/cloud/candidate-vault.js";

const candidate = "00000000-0000-4000-8000-000000000001";
const handoff = "00000000-0000-4000-8000-000000000002";
const host = "jobs.example.com";
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task/reviewed/abc123";
const now = new Date("2026-11-29T15:04:00.000Z");
const nonce = "a".repeat(64);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const capturePublicKey = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const state = { cookies: [{ name: "session", value: "synthetic", domain: host,
  path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] };

function fixture() {
  const events: string[] = [];
  let bytes: Uint8Array | undefined;
  const intents = { requireConsented: vi.fn(async () => ({ ownerTaskArn: taskArn,
    capturePublicKey, captureNonce: nonce })),
    reserveSave: vi.fn(async () => { events.push("reserve"); }),
    requireSaving: vi.fn(async () => { events.push("recheck"); }),
    markSaved: vi.fn(async () => { events.push("saved"); }),
    abortSave: vi.fn(async () => { events.push("abort"); }) };
  const registry = { read: vi.fn(async () => null as unknown),
    activateFirst: vi.fn(async (_candidate: string, _host: string, _artifact: string) => {
      events.push("activate");
    }),
    activateAfterPurge: vi.fn(async () => { events.push("reconnect"); }) };
  const vault = { putSiteSession: vi.fn(async (_candidate: string, _artifact: string, plaintext: Uint8Array) => {
    events.push("encrypt"); bytes = plaintext;
  }), deleteSiteSession: vi.fn(async () => { events.push("purge"); }) };
  const assertCandidateActive = vi.fn(async () => { events.push("candidate"); });
  const capture = vi.fn(async () => { events.push("capture"); const capturedAt = now.toISOString();
    return { taskArn, capturedAt, browserState: state,
      signature: sign(null, siteCaptureMessage({ candidateId: candidate,
        handoffId: handoff, siteHost: host, taskArn, capturedAt,
        browserState: state, nonce }), privateKey).toString("base64url") };
  });
  const stopOwner = vi.fn(async () => { events.push("stop-owner"); });
  const ports = { intents: intents as unknown as DynamoSiteConnectIntents,
    registry: registry as unknown as DynamoHostedSiteSessionRegistry,
    vault: vault as unknown as CandidateVault, assertCandidateActive, capture,
    stopOwner };
  return { ports, events, intents, registry, vault, capture, stopOwner,
    getBytes: () => bytes };
}

describe("trusted hosted site session save", () => {
  it("stores the exact edited draft in the encrypted session before stopping the owner", async () => {
    const value = fixture();
    const siteCapture = await value.capture();
    const draftCheckpoint: HostedHandoffState = { version: 1, candidateId: candidate, runId: handoff,
      job: { provider: "greenhouse", employerId: "example", requisitionId: "8316689" },
      formUrl: `https://${host}/jobs/8316689`, resumeSha256: "a".repeat(64),
      formManifestHash: "b".repeat(64), textEdits: [{ htmlName: "answer", value: "Unsaved edit" }],
      capturedAt: siteCapture.capturedAt, blockerCodes: ["user-draft"], browserState: state };
    let stored: Buffer | undefined;
    value.vault.putSiteSession.mockImplementationOnce(async (_candidate, _artifact, bytes) => {
      stored = Buffer.from(bytes);
    });
    const ports = { ...value.ports, capture: async () => ({ siteCapture, draftCheckpoint }),
      expectedDraft: draftCheckpoint };
    await expect(saveHostedSiteSession(candidate, handoff, host, { ...ports,
      expectedDraft: { ...draftCheckpoint, formUrl: `https://${host}/jobs/999` } }, () => now))
      .rejects.toThrow("approved application");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
    const saved = await saveHostedSiteSession(candidate, handoff, host, ports, () => now);
    expect(Date.parse(saved.expiresAt) - now.getTime()).toBe(86400_000);
    const session = decodeHostedSiteSession(stored!, { candidateId: candidate, artifactId: saved.artifactId,
      siteHost: host }, now);
    expect(siteSessionHandoff(session)).toEqual(draftCheckpoint);
    expect(session.draft?.sourceTaskArn).toBe(taskArn);
    expect(value.stopOwner).toHaveBeenCalledWith(candidate, taskArn);
  });

  it("requires consent and exact owner task, then encrypts before conditional activation", async () => {
    const value = fixture();
    const result = await saveHostedSiteSession(candidate, handoff, host, value.ports, () => now);
    expect(result.artifactId).toMatch(/^[a-f0-9-]{36}$/);
    expect(value.capture).toHaveBeenCalledWith(candidate, handoff, host, taskArn);
    expect(value.events).toEqual(["candidate", "capture", "candidate", "reserve",
      "encrypt", "candidate", "recheck", "activate", "stop-owner", "saved"]);
    expect(value.stopOwner).toHaveBeenCalledWith(candidate, taskArn);
    expect(value.registry.activateFirst).toHaveBeenCalledWith(candidate, host,
      result.artifactId, Math.floor(now.getTime() / 1000),
      Math.floor(Date.parse(result.expiresAt) / 1000), handoff);
    expect(value.getBytes()?.every(byte => byte === 0)).toBe(true);
    expect(value.vault.deleteSiteSession).not.toHaveBeenCalled();
  });

  it("rejects a capture from another ECS task without uploading credentials", async () => {
    const value = fixture();
    const captured = await value.capture();
    value.capture.mockResolvedValueOnce({ ...captured, taskArn: taskArn + "other" });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("task changed");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("rejects changed browser state after the owner task signs it", async () => {
    const value = fixture();
    const captured = await value.capture();
    value.capture.mockResolvedValueOnce({ ...captured, browserState: { cookies: [], origins: [] } });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("proof is invalid");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("rejects a capture signed for another handoff even with the same task", async () => {
    const value = fixture();
    const captured = await value.capture();
    const signature = sign(null, siteCaptureMessage({ candidateId: candidate,
      handoffId: "00000000-0000-4000-8000-000000000003", siteHost: host,
      taskArn, capturedAt: captured.capturedAt, browserState: state, nonce }), privateKey)
      .toString("base64url");
    value.capture.mockResolvedValueOnce({ ...captured, signature });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("proof is invalid");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("rejects a capture whose task signing key differs from the bound intent", async () => {
    const value = fixture();
    const otherKey = generateKeyPairSync("ed25519").publicKey
      .export({ format: "der", type: "spki" }).toString("base64url");
    value.intents.requireConsented.mockResolvedValueOnce({ ownerTaskArn: taskArn,
      capturePublicKey: otherKey, captureNonce: nonce });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("proof is invalid");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("rejects a capture whose nonce differs from the bound intent", async () => {
    const value = fixture();
    value.intents.requireConsented.mockResolvedValueOnce({ ownerTaskArn: taskArn,
      capturePublicKey, captureNonce: "b".repeat(64) });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("proof is invalid");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("rejects a stale capture even when the task signed it", async () => {
    const value = fixture();
    const capturedAt = new Date(now.getTime() - 61_000).toISOString();
    const signature = sign(null, siteCaptureMessage({ candidateId: candidate,
      handoffId: handoff, siteHost: host, taskArn, capturedAt,
      browserState: state, nonce }), privateKey).toString("base64url");
    value.capture.mockResolvedValueOnce({ taskArn, capturedAt, browserState: state, signature });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("stale");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("rejects an oversized capture before hashing or vault upload", async () => {
    const value = fixture();
    const signed = await value.capture();
    const captured = { ...signed, browserState: structuredClone(signed.browserState) };
    captured.browserState.cookies[0]!.value = "x".repeat(121 * 1024);
    value.capture.mockResolvedValueOnce(captured);
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("oversized");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("rejects changed task binding after capture before reserving upload", async () => {
    const value = fixture();
    value.intents.requireConsented.mockResolvedValueOnce({ ownerTaskArn: taskArn,
      capturePublicKey, captureNonce: nonce });
    value.intents.requireConsented.mockResolvedValueOnce({ ownerTaskArn: taskArn,
      capturePublicKey, captureNonce: "b".repeat(64) });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("binding changed");
    expect(value.intents.reserveSave).not.toHaveBeenCalled();
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
  });

  it("encrypts the signed snapshot when the capture result mutates during an await", async () => {
    const value = fixture();
    const signed = await value.capture();
    const captured = { ...signed, browserState: structuredClone(signed.browserState) };
    const original = structuredClone(captured.browserState);
    value.capture.mockResolvedValueOnce(captured);
    let encrypted: { capturedAt: string; browserState: typeof state } | undefined;
    value.vault.putSiteSession.mockImplementationOnce(async (_candidate, _artifact, bytes) => {
      encrypted = JSON.parse(Buffer.from(bytes).toString("utf8"));
    });
    value.ports.assertCandidateActive = vi.fn(async () => {
      if (value.ports.assertCandidateActive.mock.calls.length === 2) {
        captured.browserState.cookies[0]!.value = "injected-after-proof";
        captured.capturedAt = new Date(now.getTime() + 20_000).toISOString();
      }
    });
    await saveHostedSiteSession(candidate, handoff, host, value.ports, () => now);
    expect(encrypted?.browserState).toEqual(original);
    expect(encrypted?.capturedAt).toBe(now.toISOString());
  });

  it("purges every orphan version before restoring retryable consent after activation fails", async () => {
    const value = fixture();
    value.registry.activateFirst.mockImplementationOnce(async () => {
      value.events.push("activate");
      throw Object.assign(new Error("conditional race"), { name: "ConditionalCheckFailedException" });
    });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("conditional race");
    expect(value.events.slice(-4)).toEqual(["recheck", "activate", "purge", "abort"]);
    expect(value.intents.markSaved).not.toHaveBeenCalled();
    expect(value.getBytes()?.every(byte => byte === 0)).toBe(true);
  });

  it("keeps the saving intent when orphan purge is uncertain", async () => {
    const value = fixture();
    value.registry.activateFirst.mockRejectedValueOnce(
      Object.assign(new Error("conditional race"), { name: "ConditionalCheckFailedException" }));
    value.vault.deleteSiteSession.mockRejectedValueOnce(new Error("purge unavailable"));
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("purge unavailable");
    expect(value.intents.abortSave).not.toHaveBeenCalled();
  });

  it("retains a committed session and marks it saved when activation response is lost", async () => {
    const value = fixture();
    let committedArtifact = "";
    value.registry.activateFirst.mockImplementationOnce(async (_candidate, _host, artifact) => {
      committedArtifact = artifact;
      throw new Error("transport response lost");
    });
    value.registry.read.mockImplementationOnce(async () => null);
    value.registry.read.mockImplementationOnce(async () => ({ artifactId: committedArtifact,
      revision: 1, state: "active" }));
    const result = await saveHostedSiteSession(candidate, handoff, host, value.ports, () => now);
    expect(result.artifactId).toBe(committedArtifact);
    expect(value.registry.read).toHaveBeenCalledTimes(2);
    expect(value.intents.markSaved).toHaveBeenCalledOnce();
    expect(value.vault.deleteSiteSession).not.toHaveBeenCalled();
    expect(value.intents.abortSave).not.toHaveBeenCalled();
    expect(value.getBytes()?.every(byte => byte === 0)).toBe(true);
  });

  it("keeps a committed save due when the sign-in owner has not stopped", async () => {
    const value = fixture();
    value.stopOwner.mockRejectedValueOnce(new Error("ECS still stopping"));
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports,
      () => now)).rejects.toThrow("ECS still stopping");
    expect(value.stopOwner).toHaveBeenCalledWith(candidate, taskArn);
    expect(value.intents.markSaved).not.toHaveBeenCalled();
    expect(value.vault.deleteSiteSession).not.toHaveBeenCalled();
    expect(value.intents.abortSave).not.toHaveBeenCalled();
  });

  it("preserves encrypted state and saving intent when activation status cannot be read", async () => {
    const value = fixture();
    value.registry.activateFirst.mockRejectedValueOnce(new Error("transport response lost"));
    value.registry.read.mockImplementationOnce(async () => null);
    value.registry.read.mockRejectedValueOnce(new Error("Dynamo read unavailable"));
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("Dynamo read unavailable");
    expect(value.vault.deleteSiteSession).not.toHaveBeenCalled();
    expect(value.intents.abortSave).not.toHaveBeenCalled();
    expect(value.intents.markSaved).not.toHaveBeenCalled();
    expect(value.getBytes()?.every(byte => byte === 0)).toBe(true);
  });

  it("retains the object after an ambiguous transport failure even if the first read is old", async () => {
    const value = fixture();
    value.registry.activateFirst.mockRejectedValueOnce(new Error("transport response lost"));
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("requires reconciliation");
    expect(value.registry.read).toHaveBeenCalledTimes(2);
    expect(value.vault.deleteSiteSession).not.toHaveBeenCalled();
    expect(value.intents.abortSave).not.toHaveBeenCalled();
  });
});

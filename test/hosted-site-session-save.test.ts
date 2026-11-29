import { describe, expect, it, vi } from "vitest";
import { saveHostedSiteSession } from "../src/hosted/hosted-site-session-save.js";
import type { DynamoSiteConnectIntents } from "../src/cloud/aws-site-connect-intent.js";
import type { DynamoHostedSiteSessionRegistry } from "../src/cloud/aws-hosted-site-session-registry.js";
import type { CandidateVault } from "../src/cloud/candidate-vault.js";

const candidate = "00000000-0000-4000-8000-000000000001";
const handoff = "00000000-0000-4000-8000-000000000002";
const host = "jobs.example.com";
const taskArn = "arn:aws:ecs:us-east-1:123456789012:task/reviewed/abc123";
const now = new Date("2026-11-29T15:04:00.000Z");
const state = { cookies: [{ name: "session", value: "synthetic", domain: host,
  path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }], origins: [] };

function fixture() {
  const events: string[] = [];
  let bytes: Uint8Array | undefined;
  const intents = { requireConsented: vi.fn(async () => ({ ownerTaskArn: taskArn })),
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
  const capture = vi.fn(async () => { events.push("capture"); return {
    taskArn, capturedAt: now.toISOString(), browserState: state };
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
    value.capture.mockResolvedValueOnce({ taskArn: taskArn + "other",
      capturedAt: now.toISOString(), browserState: state });
    await expect(saveHostedSiteSession(candidate, handoff, host, value.ports, () => now))
      .rejects.toThrow("task changed");
    expect(value.vault.putSiteSession).not.toHaveBeenCalled();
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

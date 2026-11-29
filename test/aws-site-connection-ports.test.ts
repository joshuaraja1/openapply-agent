import { describe, expect, it, vi } from "vitest";
import { AwsSiteConnectionPorts } from "../src/hosted/aws-site-connection-ports.js";
import type { DynamoHostedSiteSessionRegistry } from "../src/cloud/aws-hosted-site-session-registry.js";
import type { DynamoSiteConnectIntents } from "../src/cloud/aws-site-connect-intent.js";
import type { CandidateVault } from "../src/cloud/candidate-vault.js";

const candidate = "00000000-0000-4000-8000-000000000001";
const handoff = "00000000-0000-4000-8000-000000000002";
const artifact = "00000000-0000-4000-8000-000000000003";
const now = 1_800_000_000;
const row = { pk: `CANDIDATE#${candidate}`, sk: "SITE#jobs.example.com",
  candidateId: candidate, siteHost: "jobs.example.com", artifactId: artifact,
  revision: 1, state: "active" as const, expiresAtEpoch: now + 1000,
  createdAtEpoch: now - 20 };

function fixture() {
  const calls: string[] = [];
  const registry = { read: vi.fn(async () => null as typeof row | null),
    revoke: vi.fn(async () => { calls.push("revoke"); }),
    confirmPurged: vi.fn(async () => { calls.push("confirm"); }) };
  const intents = { begin: vi.fn(async () => handoff),
    read: vi.fn(async () => ({ siteHost: "jobs.example.com", state: "pending",
      expiresAtEpoch: now + 600 })), consent: vi.fn(async () => {}) };
  const vault = { deleteSiteSession: vi.fn(async () => { calls.push("purge"); }) };
  const tasks = { stopAndWait: vi.fn(async () => { calls.push("stop"); }) };
  const service = new AwsSiteConnectionPorts([{ name: "Employer jobs", host: "jobs.example.com" }],
    registry as unknown as DynamoHostedSiteSessionRegistry,
    intents as unknown as DynamoSiteConnectIntents,
    vault as unknown as CandidateVault, tasks, () => now);
  return { service, registry, intents, vault, tasks, calls };
}

describe("site connection account composition", () => {
  it("lists only supported-site status and starts an exact candidate handoff", async () => {
    const value = fixture();
    expect(await value.service.list(candidate)).toEqual({ supportedSites: [
      { name: "Employer jobs", host: "jobs.example.com" }], connections: [] });
    expect(await value.service.beginConnect(candidate, "jobs.example.com"))
      .toEqual({ handoffPath: `/site-connect/${handoff}` });
    expect(value.intents.begin).toHaveBeenCalledWith(candidate, "jobs.example.com", now);
    await expect(value.service.beginConnect(candidate, "other.example.com")).rejects.toThrow("Unsupported");
    expect(value.intents.begin).toHaveBeenCalledTimes(1);
  });

  it("does not start another handoff while a site is active", async () => {
    const value = fixture();
    value.registry.read.mockResolvedValueOnce(row);
    await expect(value.service.beginConnect(candidate, "jobs.example.com"))
      .rejects.toThrow("already active");
    expect(value.intents.begin).not.toHaveBeenCalled();
  });

  it("reports an expired active row as expired until its state is purged", async () => {
    const value = fixture();
    value.registry.read.mockResolvedValue({ ...row, expiresAtEpoch: now });
    expect((await value.service.list(candidate)).connections).toEqual([
      { host: "jobs.example.com", status: "expired", expiresAt: new Date(now * 1000).toISOString() },
    ]);
  });

  it("records explicit save consent for only the pending exact handoff", async () => {
    const value = fixture();
    expect(await value.service.consentToSave(candidate, handoff, "jobs.example.com"))
      .toBe("consented");
    expect(value.intents.read).toHaveBeenCalledWith(candidate, handoff);
    expect(value.intents.consent).toHaveBeenCalledWith(candidate, handoff, "jobs.example.com", now);
    value.intents.read.mockResolvedValueOnce({ siteHost: "other.example.com", state: "pending",
      expiresAtEpoch: now + 600 });
    await expect(value.service.consentToSave(candidate, handoff, "jobs.example.com"))
      .rejects.toThrow("unavailable");
    expect(value.intents.consent).toHaveBeenCalledTimes(1);
  });

  it("tombstones before stopping tasks and purging encrypted session versions", async () => {
    const value = fixture();
    value.registry.read.mockResolvedValue(row);
    expect(await value.service.disconnect(candidate, "jobs.example.com")).toBe("revoked");
    expect(value.calls).toEqual(["revoke", "stop", "purge", "confirm"]);
    expect(value.tasks.stopAndWait).toHaveBeenCalledWith(candidate, "jobs.example.com");
    expect(value.vault.deleteSiteSession).toHaveBeenCalledWith(candidate, artifact);
  });
});

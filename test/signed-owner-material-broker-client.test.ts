import { describe, expect, it, vi } from "vitest";
import { createBrokeredOwnerMaterialDataPorts, invokeOwnerMaterialBroker }
  from "../src/cloud/signed-owner-material-broker-client.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${"a".repeat(32)}`;
const artifactId = "44444444-4444-4444-8444-444444444444";
const attestationId = "55555555-5555-4555-8555-555555555555";
const scope = { candidateId, runId, leaseToken, taskArn };
const config = { region: "us-east-1", endpointId: "vpce-a1b2c3",
  privateBaseUrl: "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging" };

describe("brokered owner material data client", () => {
  it("sends only tenant-bound high-level operations", async () => {
    const operations: Record<string, unknown>[] = [];
    const invoke: typeof invokeOwnerMaterialBroker = vi.fn(async (_config, _scope, operation) => {
      operations.push(operation);
      if (operation.kind === "read-profile") return { encoding: "base64",
        bytes: Buffer.from("fictional profile").toString("base64") };
      if (operation.kind === "reserve-attempt") return { reserved: true };
      if (operation.kind === "commit-materials") return { committed: true };
      if (String(operation.kind).startsWith("create-")) return { created: true };
      return { candidateId, runId, leaseToken, leadId: attestationId };
    });
    const ports = createBrokeredOwnerMaterialDataPorts(config, scope, invoke);
    expect((await ports.loadPreIntentMaterialRun(candidateId, runId))?.leaseToken).toBe(leaseToken);
    const profile = await ports.readApprovedProfile(candidateId, artifactId);
    expect(profile.toString()).toBe("fictional profile");
    profile.fill(0);
    const record = { candidateId, runId, leaseToken, attestationId,
      jobKey: `JOB#${"b".repeat(64)}`, leadId: attestationId } as never;
    await ports.reserveProviderAttempt(record, artifactId);
    await ports.putProviderInputs(candidateId, runId, artifactId,
      Buffer.from("signed fixture"), attestationId);
    await ports.commitProviderMaterials(record, artifactId, "c".repeat(64));
    expect(operations.map(value => value.kind)).toEqual([
      "load-run", "read-profile", "reserve-attempt", "create-provider-inputs",
      "commit-materials"]);
    expect(operations[3]).toMatchObject({ attestationId, artifactId,
      objectKey: `candidates/${candidateId}/runs/${runId}/provider-inputs/${artifactId}`,
      encryptionContext: { application: "openapply", version: "1",
        candidateId, artifactId, purpose: "provider-inputs" } });
    expect(invoke).toHaveBeenCalledWith(config, scope, expect.anything());
    await expect(ports.loadPreIntentMaterialRun("99999999-9999-4999-8999-999999999999", runId))
      .rejects.toThrow();
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it("uses SigV4 and rejects redirected or oversized broker responses", async () => {
    const credentials = async () => ({ accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "fictional-secret" });
    const target = `https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging/owner-material/operation/${candidateId}/${runId}`;
    const fetcher = vi.fn(async (_url: URL, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ authorization: expect.stringContaining("AWS4-HMAC-SHA256") });
      const response = new Response(JSON.stringify({ result: { reserved: true } }),
        { status: 200, headers: { "content-type": "application/json" } });
      Object.defineProperty(response, "url", { value: target });
      return response;
    });
    expect(await invokeOwnerMaterialBroker(config, scope, { kind: "load-run" },
      { credentials, fetcher: fetcher as typeof fetch })).toEqual({ reserved: true });
    const redirected = vi.fn(async () => {
      const response = new Response("{}", { status: 200,
        headers: { "content-type": "application/json" } });
      Object.defineProperty(response, "url", { value: "https://other.example/" });
      return response;
    });
    await expect(invokeOwnerMaterialBroker(config, scope, { kind: "load-run" },
      { credentials, fetcher: redirected as typeof fetch })).rejects.toThrow();
  });

  it("reconciles lost mutation responses without repeating a write", async () => {
    const mutations: string[] = [];
    const status: Record<string, unknown>[] = [];
    const invoke: typeof invokeOwnerMaterialBroker = vi.fn(async (_config, _scope, operation) => {
      if (operation.kind === "mutation-status") {
        status.push(operation);
        return { applied: true };
      }
      mutations.push(String(operation.kind));
      throw new Error("response lost after write");
    });
    const ports = createBrokeredOwnerMaterialDataPorts(config, scope, invoke);
    const record = { candidateId, runId, leaseToken, attestationId,
      jobKey: `JOB#${"b".repeat(64)}`, leadId: attestationId } as never;
    await ports.reserveProviderAttempt(record, artifactId);
    await ports.putProviderInputs(candidateId, runId, artifactId,
      Buffer.from("signed fixture"), attestationId);
    await ports.commitProviderMaterials(record, artifactId, "c".repeat(64));
    expect(mutations).toEqual(["reserve-attempt", "create-provider-inputs",
      "commit-materials"]);
    expect(status).toHaveLength(3);
    expect(status.every(value => value.operationId === attestationId
      && value.attestationId === attestationId
      && value.captureArtifactId === artifactId)).toBe(true);
    expect(status[1]).toMatchObject({
      objectKey: `candidates/${candidateId}/runs/${runId}/provider-inputs/${artifactId}`,
      contentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const denied: typeof invokeOwnerMaterialBroker = vi.fn(async (_config, _scope, operation) => {
      if (operation.kind === "mutation-status") return { applied: false };
      throw new Error("response lost");
    });
    await expect(createBrokeredOwnerMaterialDataPorts(config, scope, denied)
      .reserveProviderAttempt(record, artifactId)).rejects.toThrow("response lost");
    expect(denied).toHaveBeenCalledTimes(2);
  });
});

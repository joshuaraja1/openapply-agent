import { describe, expect, it } from "vitest";
import { authorizeOwnerMaterialOperation, type OwnerMaterialBrokerBinding,
  type OwnerMaterialBrokerOperation } from "../src/cloud/owner-material-broker-scope.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leaseToken = "33333333-3333-4333-8333-333333333333";
const artifactId = "44444444-4444-4444-8444-444444444444";
const taskArn = `arn:aws:ecs:us-east-1:123456789012:task/reviewed/${"a".repeat(32)}`;
const attestationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const jobKey = `JOB#${"b".repeat(64)}`;
const leadId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const binding: OwnerMaterialBrokerBinding = { candidateId, runId, leaseToken, taskArn,
  expiresAtEpoch: 2_000, approvedProfileArtifactId: artifactId, jobKey, leadId };
const base = { candidateId, runId, leaseToken, taskArn };
const context = (id: string, purpose?: string) => ({ application: "openapply",
  version: "1", candidateId, artifactId: id, ...(purpose ? { purpose } : {}) });

describe("tenant-scoped material broker operation contract", () => {
  it("binds a run operation to the exact task, candidate, lease, and expiry", () => {
    const operation = { kind: "load-run", ...base } as const;
    expect(authorizeOwnerMaterialOperation(binding, operation, 1_999)).toEqual(operation);
    expect(() => authorizeOwnerMaterialOperation(binding, operation, 2_000)).toThrow();
    for (const changed of [
      { candidateId: "55555555-5555-4555-8555-555555555555" },
      { runId: "66666666-6666-4666-8666-666666666666" },
      { leaseToken: "77777777-7777-4777-8777-777777777777" },
      { taskArn: taskArn.replace("a".repeat(32), "b".repeat(32)) },
    ]) expect(() => authorizeOwnerMaterialOperation(binding,
      { ...operation, ...changed }, 1_999)).toThrow();
  });

  it("allows only the approved profile and exact run-local create prefixes", () => {
    const profile: OwnerMaterialBrokerOperation = { kind: "read-profile", ...base,
      artifactId, objectKey: `candidates/${candidateId}/artifacts/${artifactId}`,
      encryptionContext: context(artifactId) };
    expect(authorizeOwnerMaterialOperation(binding, profile, 1_999)).toMatchObject(profile);
    const inputs: OwnerMaterialBrokerOperation = { kind: "create-provider-inputs", ...base,
      artifactId, objectKey: `candidates/${candidateId}/runs/${runId}/provider-inputs/${artifactId}`,
      encryptionContext: context(artifactId, "provider-inputs"), attestationId,
      bytesBase64: Buffer.from("fictional input").toString("base64") };
    expect(authorizeOwnerMaterialOperation(binding, inputs, 1_999)).toMatchObject(inputs);
    const pdf: OwnerMaterialBrokerOperation = { kind: "create-verified-pdf", ...base,
      artifactId, objectKey: `candidates/${candidateId}/runs/${runId}/verified-job-pdfs/${artifactId}`,
      encryptionContext: context(artifactId, "verified-job-pdf"), attestationId,
      bytesBase64: Buffer.from("fictional PDF").toString("base64") };
    expect(authorizeOwnerMaterialOperation(binding, pdf, 1_999)).toMatchObject(pdf);
    expect(() => authorizeOwnerMaterialOperation(binding, { ...profile,
      artifactId: "88888888-8888-4888-8888-888888888888" }, 1_999)).toThrow();
    expect(() => authorizeOwnerMaterialOperation(binding, { ...inputs,
      objectKey: inputs.objectKey.replace(candidateId, "99999999-9999-4999-8999-999999999999") },
    1_999)).toThrow();
    expect(() => authorizeOwnerMaterialOperation(binding, { ...pdf,
      objectKey: pdf.objectKey.replace(runId, "99999999-9999-4999-8999-999999999999") },
    1_999)).toThrow();
  });

  it("rejects KMS context confusion and extra context keys", () => {
    const operation: OwnerMaterialBrokerOperation = { kind: "create-provider-inputs", ...base,
      artifactId, objectKey: `candidates/${candidateId}/runs/${runId}/provider-inputs/${artifactId}`,
      encryptionContext: context(artifactId, "provider-inputs"), attestationId,
      bytesBase64: Buffer.from("fictional input").toString("base64") };
    for (const encryptionContext of [
      { ...operation.encryptionContext, candidateId: "another" },
      { ...operation.encryptionContext, purpose: "verified-job-pdf" },
      { ...operation.encryptionContext, extra: "allowed?" },
    ]) expect(() => authorizeOwnerMaterialOperation(binding,
      { ...operation, encryptionContext }, 1_999)).toThrow();
  });

  it("rejects malformed or unknown operations received from JSON", () => {
    for (const raw of [
      { ...base, kind: "delete-object" },
      { ...base, kind: "read-profile" },
      { ...base, kind: "load-run", objectKey: "candidates/another/artifacts/file" },
      { ...base, kind: "create-verified-pdf", artifactId,
        objectKey: `candidates/${candidateId}/runs/${runId}/verified-job-pdfs/${artifactId}`,
        encryptionContext: context(artifactId, "verified-job-pdf"), extra: "ignored?" },
    ]) expect(() => authorizeOwnerMaterialOperation(binding,
      raw as OwnerMaterialBrokerOperation, 1_999)).toThrow();
  });
});

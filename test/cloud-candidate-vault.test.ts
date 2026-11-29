import { createHash, randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import {
  DeleteObjectsCommand, GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client,
} from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";
import {
  approvedFormObjectKey, artifactObjectKey, handoffObjectKey, questionApprovalObjectKey,
  receiptObjectKey, providerInputsObjectKey, verifiedJobPdfObjectKey, siteSessionObjectKey,
  CandidateVault, type ArtifactStorePort, type DataKeyPort,
} from "../src/cloud/candidate-vault.js";
import { S3ArtifactStore } from "../src/cloud/aws-artifact-store.js";

const alice = "a0000000-0000-4000-8000-000000000001";
const bob = "b0000000-0000-4000-8000-000000000002";
const resume = "10000000-0000-4000-8000-000000000001";
const profile = "10000000-0000-4000-8000-000000000002";

class FakeKeys implements DataKeyPort {
  private readonly keys = new Map<string, { key: Buffer; context: string }>();
  generatedKey?: Buffer;
  generatedContext?: Record<string, string>;
  unwrapCalls = 0;

  async generate(context: Record<string, string>) {
    this.generatedContext = { ...context };
    const key = randomBytes(32);
    const wrapped = randomBytes(32);
    this.keys.set(wrapped.toString("hex"), { key: Buffer.from(key), context: JSON.stringify(context) });
    this.generatedKey = key;
    return { plaintext: key, wrapped };
  }

  async unwrap(wrapped: Uint8Array, context: Record<string, string>) {
    this.unwrapCalls++;
    const record = this.keys.get(Buffer.from(wrapped).toString("hex"));
    if (!record || record.context !== JSON.stringify(context)) throw new Error("KMS encryption context mismatch");
    return Buffer.from(record.key);
  }
}

class FakeObjects implements ArtifactStorePort {
  readonly versions = new Map<string, Uint8Array[]>();
  async putCreateOnly(key: string, body: Uint8Array) {
    if (this.versions.has(key)) throw new Error("Artifact ID already exists");
    this.injectVersion(key, body);
  }
  injectVersion(key: string, body: Uint8Array) {
    this.versions.set(key, [...(this.versions.get(key) ?? []), Buffer.from(body)]);
  }
  async get(key: string) {
    const versions = this.versions.get(key);
    if (!versions?.length) throw new Error("No such encrypted object");
    return Buffer.from(versions[versions.length - 1]!);
  }
  async purgeVersions(prefix: string, exactKey: boolean) {
    for (const key of this.versions.keys()) {
      if (exactKey ? key === prefix : key.startsWith(prefix)) this.versions.delete(key);
    }
  }
}

describe("cloud candidate vault", () => {
  it("keeps reusable site sessions encrypted outside run and browser grant prefixes", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    const state = Buffer.from('{"cookie":"site-secret"}');
    await vault.putSiteSession(alice, profile, state);
    const key = siteSessionObjectKey(alice, profile);
    expect(keys.generatedContext).toMatchObject({ candidateId: alice,
      artifactId: profile, purpose: "site-session" });
    expect(objects.versions.has(key)).toBe(true);
    expect(objects.versions.has(artifactObjectKey(alice, profile))).toBe(false);
    expect(Buffer.from(await objects.get(key)).toString()).not.toContain("site-secret");
    const restored = await vault.readSiteSession(alice, profile);
    expect(restored).toEqual(state);
    restored.fill(0);
    await expect(vault.read(alice, profile)).rejects.toThrow();
    await expect(vault.putSiteSession(alice, profile, state)).rejects.toThrow();
    await vault.deleteSiteSession(alice, profile);
    expect(objects.versions.has(key)).toBe(false);
    await vault.putSiteSession(alice, profile, state);
    await vault.deleteCandidate(alice);
    expect(objects.versions.has(key)).toBe(false);
  });
  it("encrypts owner provider inputs and immutable PDF outside browser artifact grants", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    const inputs = Buffer.from('{"hidden":"secret-owner-value"}');
    const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 42)]);
    const digest = createHash("sha256").update(pdf).digest("hex");
    await vault.putProviderInputs(alice, bob, resume, inputs);
    expect(keys.generatedContext?.purpose).toBe("provider-inputs");
    await vault.putVerifiedJobPdf(alice, bob, profile, pdf);
    expect(keys.generatedContext?.purpose).toBe("verified-job-pdf");
    expect(objects.versions.has(artifactObjectKey(alice, resume))).toBe(false);
    expect(objects.versions.has(providerInputsObjectKey(alice, bob, resume))).toBe(true);
    expect(objects.versions.has(verifiedJobPdfObjectKey(alice, bob, profile))).toBe(true);
    expect(Buffer.from(await objects.get(providerInputsObjectKey(alice, bob, resume)))
      .toString()).not.toContain("secret-owner-value");
    const restored = await vault.readProviderInputs(alice, bob, resume);
    expect(restored).toEqual(inputs);
    restored.fill(0);
    const restoredPdf = await vault.readVerifiedJobPdf(alice, bob, profile, digest);
    expect(restoredPdf).toEqual(pdf);
    restoredPdf.fill(0);
    await expect(vault.readVerifiedJobPdf(alice, bob, profile, "a".repeat(64)))
      .rejects.toThrow("digest mismatch");
    await expect(vault.putVerifiedJobPdf(alice, bob, profile, pdf))
      .rejects.toThrow("already exists");
  });
  it("keeps exact-question answers outside browser artifacts with a distinct KMS context", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    const answer = Buffer.from("approved response");
    await vault.putQuestionApproval(alice, profile, answer);
    expect(keys.generatedContext).toMatchObject({ candidateId: alice,
      artifactId: profile, purpose: "question-approval" });
    const objectKey = questionApprovalObjectKey(alice, profile);
    expect(objects.versions.has(objectKey)).toBe(true);
    expect(objects.versions.has(artifactObjectKey(alice, profile))).toBe(false);
    expect(Buffer.from(await objects.get(objectKey)).toString()).not.toContain(answer.toString());
    const restored = await vault.readQuestionApproval(alice, profile);
    expect(restored).toEqual(answer);
    restored.fill(0);
    await expect(vault.read(alice, profile)).rejects.toThrow();
    await expect(vault.putQuestionApproval(alice, profile, answer)).rejects.toThrow();
    await vault.deleteQuestionApproval(alice, profile);
    expect(objects.versions.has(objectKey)).toBe(false);
    await vault.putQuestionApproval(alice, profile, answer);
    await vault.deleteCandidate(alice);
    expect(objects.versions.has(objectKey)).toBe(false);
  });
  it("isolates approved form secrets in a create-only encrypted run object", async () => {
    const objects = new FakeObjects();
    const vault = new CandidateVault(new FakeKeys(), objects);
    const bytes = Buffer.from('{"cookie":"private-token","answer":"Taylor"}');
    const digest = createHash("sha256").update(bytes).digest("hex");
    await vault.putApprovedForm(alice, bob, profile, bytes);
    const key = approvedFormObjectKey(alice, bob, profile);
    expect(Buffer.from(await objects.get(key)).toString()).not.toContain("private-token");
    const restored = await vault.readApprovedFormVerified(alice, bob, profile, digest);
    expect(restored).toEqual(bytes);
    restored.fill(0);
    await expect(vault.readApprovedFormVerified(alice, bob, profile, "0".repeat(64)))
      .rejects.toThrow("Approved form digest mismatch");
    await expect(vault.putApprovedForm(alice, bob, profile, bytes)).rejects.toThrow();
    await expect(vault.readApprovedFormVerified(alice, resume, profile, digest)).rejects.toThrow();
    await vault.deleteCandidate(alice);
    expect(objects.versions.has(key)).toBe(false);
  });
  it("stores worker receipts outside immutable reviewed input objects", async () => {
    const objects = new FakeObjects();
    const vault = new CandidateVault(new FakeKeys(), objects);
    await vault.put(alice, resume, Buffer.from("approved resume"));
    await vault.putReceipt(alice, bob, profile, Buffer.from("confirmation"));
    expect(objects.versions.has(artifactObjectKey(alice, resume))).toBe(true);
    expect(objects.versions.has(receiptObjectKey(alice, bob, profile))).toBe(true);
    expect(objects.versions.has(artifactObjectKey(alice, profile))).toBe(false);
    const digest = createHash("sha256").update("confirmation").digest("hex");
    const verified = await vault.readReceiptVerified(alice, bob, profile, digest);
    expect(verified.toString()).toBe("confirmation");
    verified.fill(0);
    await expect(vault.readReceiptVerified(alice, bob, profile, "0".repeat(64)))
      .rejects.toThrow("digest mismatch");
  });
  it("reads only the exact encrypted receipt slot for trusted reconciliation", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    await vault.putReceipt(alice, bob, profile, Buffer.from("exact employer receipt"));
    const actual = await vault.readReceipt(alice, bob, profile);
    expect(actual.toString()).toBe("exact employer receipt");
    actual.fill(0);
    await expect(vault.readReceipt(alice, resume, profile)).rejects.toThrow("No such");
    await expect(vault.readReceipt(alice, bob, resume)).rejects.toThrow("No such");
    const key = receiptObjectKey(alice, bob, profile);
    const envelope = JSON.parse(Buffer.from(await objects.get(key)).toString());
    envelope.tag = Buffer.alloc(16, 1).toString("base64");
    objects.injectVersion(key, Buffer.from(JSON.stringify(envelope)));
    await expect(vault.readReceipt(alice, bob, profile)).rejects.toThrow();
  });
  it("rejects an oversized receipt envelope before KMS decrypt", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    objects.injectVersion(receiptObjectKey(alice, bob, profile), Buffer.alloc(32 * 1024 + 1));
    await expect(vault.readReceipt(alice, bob, profile)).rejects.toThrow("size limit");
    expect(keys.unwrapCalls).toBe(0);
  });
  it("verifies an encrypted browser checkpoint and purges all versions with the job seeker", async () => {
    const objects = new FakeObjects();
    const vault = new CandidateVault(new FakeKeys(), objects);
    const bytes = Buffer.from("private browser state");
    const digest = createHash("sha256").update(bytes).digest("hex");
    await vault.putHandoff(alice, bob, resume, bytes);
    const key = handoffObjectKey(alice, bob, resume);
    expect(Buffer.from(await objects.get(key)).toString()).not.toContain("private browser state");
    const restored = await vault.readHandoffVerified(alice, bob, resume, digest);
    expect(restored).toEqual(bytes);
    restored.fill(0);
    await expect(vault.readHandoffVerified(alice, bob, resume, "0".repeat(64)))
      .rejects.toThrow("Handoff digest mismatch");
    await vault.deleteCandidate(alice);
    expect(objects.versions.has(key)).toBe(false);
  });
  it("encrypts artifacts with an authenticated tenant and artifact identity", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    await vault.put(alice, resume, Buffer.from("approved resume"));
    const stored = Buffer.from((await objects.get(artifactObjectKey(alice, resume)))).toString("utf8");
    expect(stored).not.toContain("approved resume");
    expect(keys.generatedKey).toEqual(Buffer.alloc(32));
    const plaintext = await vault.read(alice, resume);
    expect(plaintext.toString()).toBe("approved resume");
    plaintext.fill(0);
  });

  it("keeps the first artifact immutable when an upload is retried", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    await vault.put(alice, resume, Buffer.from("original resume"));
    await expect(vault.put(alice, resume, Buffer.from("different resume")))
      .rejects.toThrow("already exists");
    expect(keys.generatedKey).toEqual(Buffer.alloc(32));
    expect(objects.versions.get(artifactObjectKey(alice, resume))).toHaveLength(1);
    const saved = await vault.read(alice, resume);
    expect(saved.toString()).toBe("original resume");
    saved.fill(0);
  });

  it("rejects ciphertext tampering and a copied object under another candidate", async () => {
    const keys = new FakeKeys();
    const objects = new FakeObjects();
    const vault = new CandidateVault(keys, objects);
    await vault.put(alice, resume, Buffer.from("private history"));
    const aliceBody = JSON.parse(Buffer.from(await objects.get(artifactObjectKey(alice, resume))).toString());
    const corrupted = Buffer.from(aliceBody.ciphertext, "base64");
    corrupted[0] = corrupted[0]! ^ 1;
    aliceBody.ciphertext = corrupted.toString("base64");
    objects.injectVersion(artifactObjectKey(alice, resume), Buffer.from(JSON.stringify(aliceBody)));
    await expect(vault.read(alice, resume)).rejects.toThrow();

    objects.injectVersion(artifactObjectKey(bob, resume), Buffer.from(JSON.stringify(aliceBody)));
    const before = keys.unwrapCalls;
    await expect(vault.read(bob, resume)).rejects.toThrow("identity");
    expect(keys.unwrapCalls).toBe(before);
    aliceBody.candidateId = bob;
    objects.injectVersion(artifactObjectKey(bob, resume), Buffer.from(JSON.stringify(aliceBody)));
    await expect(vault.read(bob, resume)).rejects.toThrow("context mismatch");
  });

  it("rejects unsafe IDs before selecting any object key", async () => {
    const vault = new CandidateVault(new FakeKeys(), new FakeObjects());
    await expect(vault.read("../other-candidate", resume)).rejects.toThrow();
    await expect(vault.deleteCandidate(alice.toUpperCase())).rejects.toThrow();
  });

  it("restores into a private temporary file and removes it on cleanup", async () => {
    const vault = new CandidateVault(new FakeKeys(), new FakeObjects());
    await vault.put(alice, profile, Buffer.from("profile snapshot"));
    const restored = await vault.restoreToPrivateTemp(alice, profile);
    expect((await readFile(restored.path)).toString()).toBe("profile snapshot");
    if (process.platform !== "win32") {
      expect((await stat(restored.path)).mode & 0o077).toBe(0);
    }
    await restored.cleanup();
    await expect(stat(restored.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("deletes all candidate versions while preserving another tenant", async () => {
    const objects = new FakeObjects();
    const vault = new CandidateVault(new FakeKeys(), objects);
    await vault.put(alice, resume, Buffer.from("v1"));
    // A legacy version can exist even though new vault writes are create-only.
    objects.injectVersion(artifactObjectKey(alice, resume),
      await objects.get(artifactObjectKey(alice, resume)));
    await vault.put(alice, profile, Buffer.from("profile"));
    await vault.put(bob, resume, Buffer.from("bob"));
    await vault.deleteArtifact(alice, resume);
    expect(objects.versions.has(artifactObjectKey(alice, resume))).toBe(false);
    await vault.deleteCandidate(alice);
    expect([...objects.versions.keys()]).toEqual([artifactObjectKey(bob, resume)]);
  });

  it("purges every orphan receipt version after a delayed trusted write", async () => {
    const objects = new FakeObjects();
    const vault = new CandidateVault(new FakeKeys(), objects);
    const lateReceipt = receiptObjectKey(alice, bob, profile);
    const otherReceipt = receiptObjectKey(bob, alice, profile);
    await vault.putReceipt(alice, bob, profile, Buffer.from("late confirmation"));
    objects.injectVersion(lateReceipt, await objects.get(lateReceipt));
    await vault.putReceipt(bob, alice, profile, Buffer.from("other tenant"));
    await vault.deleteCandidate(alice);
    expect(objects.versions.has(lateReceipt)).toBe(false);
    expect(objects.versions.has(otherReceipt)).toBe(true);
  });
});

describe("S3 version purge", () => {
  it("uses an atomic conditional create for every new artifact", async () => {
    const send = vi.fn(async (command: unknown) => {
      if (!(command instanceof PutObjectCommand)) throw new Error("Unexpected AWS command");
      expect(command.input.IfNoneMatch).toBe("*");
      return {};
    });
    const store = new S3ArtifactStore({ send } as unknown as S3Client, "private-bucket");
    await store.putCreateOnly(artifactObjectKey(alice, resume), Buffer.from("encrypted"));
    expect(send).toHaveBeenCalledOnce();
  });

  it("reads a bounded encrypted object stream", async () => {
    const send = vi.fn(async (command: unknown) => {
      if (!(command instanceof GetObjectCommand)) throw new Error("Unexpected AWS command");
      return {
        ContentLength: 4,
        Body: { transformToWebStream: () => new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from("ab"));
            controller.enqueue(Buffer.from("cd"));
            controller.close();
          },
        }) },
      };
    });
    const store = new S3ArtifactStore({ send } as unknown as S3Client, "private-bucket");
    expect(Buffer.from(await store.get(artifactObjectKey(alice, resume))).toString()).toBe("abcd");
  });

  it("cancels an oversized S3 receipt before streaming its body", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const send = vi.fn(async () => ({ ContentLength: 32 * 1024 + 1,
      Body: { transformToWebStream: () => stream } }));
    const store = new S3ArtifactStore({ send } as unknown as S3Client, "private-bucket");
    await expect(store.get(receiptObjectKey(alice, bob, profile), 32 * 1024))
      .rejects.toThrow("oversized");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("walks all version and delete-marker pages but deletes only the exact key", async () => {
    const key = artifactObjectKey(alice, resume);
    const deleted: { Key?: string | undefined; VersionId?: string | undefined }[] = [];
    const remaining = new Set(["v2", "v1", "deleted"]);
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof ListObjectVersionsCommand) {
        if (remaining.has("v2")) return {
          Versions: [{ Key: key, VersionId: "v2" }, { Key: key + "-other", VersionId: "wrong" }],
          IsTruncated: true, NextKeyMarker: key, NextVersionIdMarker: "v2",
        };
        return { Versions: remaining.has("v1") ? [{ Key: key, VersionId: "v1" }] : [],
          DeleteMarkers: remaining.has("deleted") ? [{ Key: key, VersionId: "deleted" }] : [],
          IsTruncated: false };
      }
      if (command instanceof DeleteObjectsCommand) {
        deleted.push(...(command.input.Delete?.Objects ?? []));
        for (const item of command.input.Delete?.Objects ?? []) remaining.delete(item.VersionId ?? "");
        return {};
      }
      throw new Error("Unexpected AWS command");
    });
    const store = new S3ArtifactStore({ send } as unknown as S3Client, "private-bucket");
    await store.purgeVersions(key, true);
    expect(deleted).toEqual([
      { Key: key, VersionId: "v2" },
      { Key: key, VersionId: "v1" },
      { Key: key, VersionId: "deleted" },
    ]);
  });

  it("does not accept a stalled paginated listing or partial deletion", async () => {
    const key = artifactObjectKey(alice, resume);
    const stalled = new S3ArtifactStore({ send: async () => ({
      IsTruncated: true, NextKeyMarker: key, NextVersionIdMarker: "v1",
    }) } as unknown as S3Client, "private-bucket");
    await expect(stalled.purgeVersions(key, true)).rejects.toThrow("did not advance");

    const failed = new S3ArtifactStore({ send: async (command: unknown) =>
      command instanceof ListObjectVersionsCommand
        ? { Versions: [{ Key: key, VersionId: "v1" }], IsTruncated: false }
        : { Errors: [{ Key: key, VersionId: "v1" }] },
    } as unknown as S3Client, "private-bucket");
    await expect(failed.purgeVersions(key, true)).rejects.toThrow("could not delete");
  });

  it("purges all versions for one candidate prefix without touching another", async () => {
    const prefix = `candidates/${alice}/`;
    const other = artifactObjectKey(bob, resume);
    const deleted: string[] = [];
    const remaining = new Set(["v1", "v2"]);
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof ListObjectVersionsCommand) return {
        Versions: [
          ...(remaining.has("v1") ? [{ Key: artifactObjectKey(alice, resume), VersionId: "v1" }] : []),
          ...(remaining.has("v2") ? [{ Key: artifactObjectKey(alice, profile), VersionId: "v2" }] : []),
          { Key: other, VersionId: "foreign" },
        ],
        IsTruncated: false,
      };
      if (command instanceof DeleteObjectsCommand) {
        deleted.push(...(command.input.Delete?.Objects ?? []).map((item) => item.Key ?? ""));
        for (const item of command.input.Delete?.Objects ?? []) remaining.delete(item.VersionId ?? "");
        return {};
      }
      throw new Error("Unexpected AWS command");
    });
    const store = new S3ArtifactStore({ send } as unknown as S3Client, "private-bucket");
    await store.purgeVersions(prefix, false);
    expect(deleted.sort()).toEqual([artifactObjectKey(alice, resume), artifactObjectKey(alice, profile)].sort());
  });

  it("deletes a bounded version page and relists so later pages cannot be skipped", async () => {
    const prefix = `candidates/${alice}/`;
    const key = artifactObjectKey(alice, resume);
    let remaining = 1500;
    let maxDelete = 0;
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof ListObjectVersionsCommand) {
        expect(command.input.KeyMarker).toBeUndefined();
        const pageSize = Math.min(1000, remaining);
        return { Versions: Array.from({ length: pageSize }, (_, index) => ({
          Key: key, VersionId: `v${remaining - index}` })), IsTruncated: remaining > pageSize };
      }
      if (command instanceof DeleteObjectsCommand) {
        const count = command.input.Delete?.Objects?.length ?? 0;
        maxDelete = Math.max(maxDelete, count);
        remaining -= count;
        return {};
      }
      throw new Error("Unexpected AWS command");
    });
    const store = new S3ArtifactStore({ send } as unknown as S3Client, "private-bucket");
    await store.purgeVersions(prefix, false);
    expect(remaining).toBe(0);
    expect(maxDelete).toBe(1000);
    expect(send.mock.calls.filter(([command]) => command instanceof DeleteObjectsCommand)).toHaveLength(2);
  });

  it("advances past nonmatching exact-key pages without deleting them", async () => {
    const key = artifactObjectKey(alice, resume);
    let exactPresent = true;
    const deleted: string[] = [];
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof ListObjectVersionsCommand) {
        if (!command.input.KeyMarker) return { Versions: [{ Key: `${key}-other`, VersionId: "other" }],
          IsTruncated: exactPresent, NextKeyMarker: "next", NextVersionIdMarker: "other" };
        return { Versions: exactPresent ? [{ Key: key, VersionId: "exact" }] : [],
          IsTruncated: false };
      }
      if (command instanceof DeleteObjectsCommand) {
        deleted.push(...(command.input.Delete?.Objects ?? []).map(item => item.VersionId ?? ""));
        exactPresent = false;
        return {};
      }
      throw new Error("Unexpected AWS command");
    });
    const store = new S3ArtifactStore({ send } as unknown as S3Client, "private-bucket");
    await store.purgeVersions(key, true);
    expect(deleted).toEqual(["exact"]);
  });
});

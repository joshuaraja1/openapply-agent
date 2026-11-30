import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { GetCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handleProfileHistoryHttp } from "../src/hosted/profile-history-http.js";
import { DynamoProfileHistoryStore } from "../src/hosted/aws-profile-history-store.js";

const origin = "https://staging.openapplyagent.xyz";
const candidateId = "11111111-1111-4111-8111-111111111111";
const artifactId = "22222222-2222-4222-8222-222222222222";
const versionId = createHash("sha256").update(`openapply:profile-version:${artifactId}`)
  .digest("hex").slice(0, 16);
const pk = `CANDIDATE#${candidateId}`;
const sk = `PROFILE#${artifactId}`;
const token = "Bearer a.b.c";

function request(path = "/api/candidates/profiles", headers: Record<string, string> = {}) {
  return new Request(`${origin}${path}`, { headers: { authorization: token,
    "sec-fetch-site": "same-origin", ...headers } });
}

describe("signed-in saved profile versions", () => {
  it("derives tenant from token and returns only redacted marker metadata", async () => {
    const list = vi.fn(async () => ({ profiles: [{ versionId, applicationProfileReady: true,
      verifiedAtEpoch: 1790000000000 }], nextCursor: null }));
    const deps = { appOrigin: origin, verifySubject: vi.fn(async () => "subject-a"),
      candidateIdForSubject: vi.fn(() => candidateId), list };
    const response = await handleProfileHistoryHttp(request(), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(list).toHaveBeenCalledWith(candidateId, "subject-a", undefined);
    expect(await response.json()).toEqual({ profiles: [{ versionId,
      applicationProfileReady: true, verifiedAtEpoch: 1790000000000 }], nextCursor: null });
    expect((await handleProfileHistoryHttp(request("/api/candidates/profiles?candidateId=other"), deps)).status).toBe(400);
    expect((await handleProfileHistoryHttp(request("/api/candidates/profiles", {
      "sec-fetch-site": "cross-site" }), deps)).status).toBe(403);
    expect((await handleProfileHistoryHttp(request("/api/candidates/profiles", {
      authorization: "" }), deps)).status).toBe(401);
  });

  it("rejects extra private fields rather than echoing them", async () => {
    const response = await handleProfileHistoryHttp(request(), { appOrigin: origin,
      verifySubject: async () => "subject-a", candidateIdForSubject: () => candidateId,
      list: async () => ({ profiles: [{ versionId, applicationProfileReady: true,
        verifiedAtEpoch: null, resumeName: "private.pdf" }], nextCursor: null }) });
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private.pdf");
  });

  it("queries only the signed-in partition and excludes pending uploads", async () => {
    const send = vi.fn(async (command: GetCommand | QueryCommand) => {
      if (command instanceof GetCommand) return { Item: undefined };
      return { Items: [{ pk, sk, artifactId, candidateId, subjectId: "subject-a",
        status: "verified", verifiedAtEpoch: 1790000000000, applicationProfileReady: true,
        privateAnswer: "do not return" },
      { pk, sk: "PROFILE#33333333-3333-4333-8333-333333333333",
        artifactId: "33333333-3333-4333-8333-333333333333", candidateId,
        subjectId: "subject-a", status: "pending" }] };
    });
    const store = new DynamoProfileHistoryStore({ send } as unknown as DynamoDBDocumentClient, "ledger");
    expect(await store.list(candidateId, "subject-a")).toEqual({ profiles: [{ versionId,
      applicationProfileReady: true, verifiedAtEpoch: 1790000000000 }], nextCursor: null });
    expect((send.mock.calls[1]![0] as QueryCommand).input).toMatchObject({
      TableName: "ledger", ConsistentRead: true, Limit: 20,
      ExpressionAttributeValues: { ":pk": pk, ":prefix": "PROFILE#" },
    });
  });

  it("fails closed on cross-subject markers and deletion", async () => {
    const send = vi.fn(async (command: GetCommand | QueryCommand) => command instanceof GetCommand
      ? { Item: undefined } : { Items: [{ pk, sk, artifactId, candidateId,
        subjectId: "subject-b", status: "verified" }] });
    const store = new DynamoProfileHistoryStore({ send } as unknown as DynamoDBDocumentClient, "ledger");
    await expect(store.list(candidateId, "subject-a")).rejects.toThrow("identity mismatch");
    const deletedDb = { send: vi.fn(async () => ({ Item: { pk, sk: "DELETED" } })) };
    const deleted = new DynamoProfileHistoryStore(deletedDb as unknown as DynamoDBDocumentClient, "ledger");
    expect(await deleted.list(candidateId, "subject-a")).toEqual({ profiles: [], nextCursor: null });
  });
});

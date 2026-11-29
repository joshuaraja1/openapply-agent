import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { DynamoHostedSiteSessionRegistry } from
  "../src/cloud/aws-hosted-site-session-registry.js";

const candidateId = "a0000000-0000-4000-8000-000000000001";
const artifactId = "b0000000-0000-4000-8000-000000000002";
const handoffId = "c0000000-0000-4000-8000-000000000003";
const siteHost = "job-boards.greenhouse.io";
const table = "openapply-staging-site-sessions";
const deletionTable = "openapply-staging-run-ledger";

describe("durable site session registry", () => {
  it("uses a strongly consistent exact candidate/site read", async () => {
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      && command.input.TableName === table ? { Item: { pk: `CANDIDATE#${candidateId}`,
        sk: `SITE#${siteHost}`, candidateId, siteHost, artifactId, revision: 1,
        state: "active", createdAtEpoch: 100, expiresAtEpoch: 200,
        lifecycleState: "ACTIVE", lifecycleDueEpoch: 200 } } : {});
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table, deletionTable);
    expect(await registry.requireActive(candidateId, siteHost, artifactId, 1, 150))
      .toMatchObject({ artifactId, revision: 1 });
    const command = send.mock.calls[0]![0] as GetCommand;
    expect(command).toBeInstanceOf(GetCommand);
    expect(command.input).toMatchObject({ TableName: table, ConsistentRead: true,
      Key: { pk: `CANDIDATE#${candidateId}`, sk: `SITE#${siteHost}` } });
    await expect(registry.requireActive(candidateId, siteHost, artifactId, 1, 200))
      .rejects.toThrow("revoked or expired");
  });

  it("refuses a stored site session once account deletion is tombstoned", async () => {
    const row = { pk: `CANDIDATE#${candidateId}`, sk: `SITE#${siteHost}`,
      candidateId, siteHost, artifactId, revision: 1, state: "active",
      createdAtEpoch: 100, expiresAtEpoch: 200,
      lifecycleState: "ACTIVE", lifecycleDueEpoch: 200 };
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      ? { Item: command.input.TableName === table ? row : { pk: row.pk, sk: "DELETED" } } : {});
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table, deletionTable);
    await expect(registry.requireActive(candidateId, siteHost, artifactId, 1, 150))
      .rejects.toThrow("revoked or expired");
    const markerRead = send.mock.calls[1]![0] as GetCommand;
    expect(markerRead.input).toMatchObject({ TableName: deletionTable, ConsistentRead: true,
      Key: { pk: row.pk, sk: "DELETED" } });
  });

  it("fails closed when an active read lacks deletion-ledger configuration", async () => {
    const send = vi.fn();
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table);
    await expect(registry.requireActive(candidateId, siteHost, artifactId, 1, 150))
      .rejects.toThrow("deletion fence table");
    expect(send).not.toHaveBeenCalled();
  });

  it("creates only when absent and refuses expiry beyond 30 days", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table, deletionTable);
    await registry.activateFirst(candidateId, siteHost, artifactId, 100, 200, handoffId);
    const command = send.mock.calls[0]![0] as TransactWriteCommand;
    expect(command).toBeInstanceOf(TransactWriteCommand);
    expect(command.input.ClientRequestToken).toBe(artifactId);
    expect(command.input.TransactItems?.[0]?.ConditionCheck).toMatchObject({
      TableName: deletionTable, Key: { pk: `CANDIDATE#${candidateId}`, sk: "DELETED" },
      ConditionExpression: "attribute_not_exists(pk)" });
    expect(command.input.TransactItems?.[1]?.ConditionCheck).toMatchObject({
      TableName: table, Key: { pk: `CANDIDATE#${candidateId}`, sk: `CONNECT#${handoffId}` },
      ExpressionAttributeValues: { ":artifact": artifactId, ":saving": "saving" } });
    expect(command.input.TransactItems?.[2]?.Put?.ConditionExpression)
      .toContain("attribute_not_exists(pk)");
    expect(command.input.TransactItems?.[2]?.Put?.Item)
      .toMatchObject({ lifecycleState: "ACTIVE", lifecycleDueEpoch: 200 });
    await expect(registry.activateFirst(candidateId, siteHost, artifactId,
      100, 100 + 31 * 86400, handoffId)).rejects.toThrow("expiration");
  });

  it("reconnects only after purge and with a changed artifact", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table, deletionTable);
    await registry.activateAfterPurge(candidateId, siteHost, 3, artifactId, 100, 200, handoffId);
    const command = send.mock.calls[0]![0] as TransactWriteCommand;
    expect(command).toBeInstanceOf(TransactWriteCommand);
    expect(command.input.TransactItems?.[0]?.ConditionCheck?.TableName).toBe(deletionTable);
    const update = command.input.TransactItems?.[2]?.Update;
    expect(update?.ConditionExpression).toContain("purgeComplete=:yes");
    expect(update?.ConditionExpression).toContain("artifactId<>:artifact");
    expect(update?.ExpressionAttributeValues).toMatchObject({ ":prior": 3, ":next": 4 });
    expect(update?.UpdateExpression).toContain("lifecycleState=:lifecycle");
  });

  it("fails closed if activation lacks the durable deletion table", async () => {
    const send = vi.fn();
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table);
    await expect(registry.activateFirst(candidateId, siteHost, artifactId, 100, 200, handoffId))
      .rejects.toThrow("deletion fence table");
    await expect(registry.activateAfterPurge(candidateId, siteHost, 1, artifactId, 100, 200, handoffId))
      .rejects.toThrow("deletion fence table");
    expect(send).not.toHaveBeenCalled();
  });

  it("writes a revocation tombstone before setting a post-purge TTL", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table);
    await registry.revoke(candidateId, siteHost, 3, artifactId, 100);
    await registry.confirmPurged(candidateId, siteHost, 3, artifactId, 200);
    const revoke = send.mock.calls[0]![0] as UpdateCommand;
    const confirm = send.mock.calls[1]![0] as UpdateCommand;
    expect(revoke.input.UpdateExpression).toContain("#state=:revoked");
    expect(revoke.input.UpdateExpression).toContain("lifecycleState=:lifecycle");
    expect(revoke.input.UpdateExpression).not.toContain("ttlEpoch");
    expect(confirm.input.ConditionExpression).toContain("purgeComplete=:no");
    expect(confirm.input.ExpressionAttributeValues).toMatchObject({ ":ttl": 200 + 90 * 86400 });
    expect(confirm.input.UpdateExpression).toContain("REMOVE lifecycleState, lifecycleDueEpoch");
  });

  it("rejects foreign or internal site hosts", async () => {
    const registry = new DynamoHostedSiteSessionRegistry({ send: vi.fn() } as never, table);
    await expect(registry.read(candidateId, "127.0.0.1")).rejects.toThrow();
    await expect(registry.read(candidateId, "metadata.internal")).rejects.toThrow();
  });

  it("queries only bounded due rows and treats the GSI as an eventual hint", async () => {
    const send = vi.fn(async (_command: unknown) => ({ Items: [{
      pk: `CANDIDATE#${candidateId}`, sk: `SITE#${siteHost}`, candidateId, siteHost,
      artifactId, revision: 1, state: "revoked", createdAtEpoch: 100,
      expiresAtEpoch: 200, revokedAtEpoch: 201, purgeComplete: true,
      ttlEpoch: 300,
    }], LastEvaluatedKey: { pk: "last", sk: "site", lifecycleState: "ACTIVE",
      lifecycleDueEpoch: 200 } }));
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table);
    const result = await registry.listDue("ACTIVE", 250, 20);
    expect(result.rows).toHaveLength(1); // stale GSI projection is re-read before action
    expect(result.cursor).toEqual({ pk: "last", sk: "site", lifecycleState: "ACTIVE",
      lifecycleDueEpoch: 200 });
    const command = send.mock.calls[0]![0] as QueryCommand;
    expect(command).toBeInstanceOf(QueryCommand);
    expect(command.input).toMatchObject({ IndexName: "LifecycleDueIndex", Limit: 20,
      ExpressionAttributeValues: { ":state": "ACTIVE", ":now": 250 } });
    await expect(registry.listDue("ACTIVE", 250, 26)).rejects.toThrow("limit");
  });

  it("persists a versioned cursor and wraps it with a conditional update", async () => {
    const pointer = { pk: `CANDIDATE#${candidateId}`, sk: `SITE#${siteHost}`,
      lifecycleState: "ACTIVE" as const, lifecycleDueEpoch: 200 };
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      ? { Item: { pk: "SWEEP#SITE_SESSION", sk: "STATE#ACTIVE", version: 7,
        cursor: pointer } } : {});
    const registry = new DynamoHostedSiteSessionRegistry({ send } as never, table);
    expect(await registry.readSweepCursor("ACTIVE")).toEqual({ version: 7,
      cursor: pointer });
    await registry.advanceSweepCursor("ACTIVE", 7, pointer, 250);
    await registry.advanceSweepCursor("ACTIVE", 8, undefined, 260);
    const advance = send.mock.calls[1]![0] as UpdateCommand;
    const wrap = send.mock.calls[2]![0] as UpdateCommand;
    expect(advance.input.ConditionExpression).toBe("#version=:prior");
    expect(advance.input.ExpressionAttributeValues).toMatchObject({ ":prior": 7,
      ":next": 8, ":cursor": pointer });
    expect(wrap.input.UpdateExpression).toContain("REMOVE cursor");
    await expect(registry.advanceSweepCursor("REVOKED", 8, pointer, 260))
      .rejects.toThrow("cursor");
  });
});

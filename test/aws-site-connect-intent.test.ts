import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DynamoSiteConnectIntents } from "../src/cloud/aws-site-connect-intent.js";

const candidate = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000009";
const handoff = "00000000-0000-4000-8000-000000000002";
const now = 1_800_000_000;
const capturePublicKey = generateKeyPairSync("ed25519").publicKey
  .export({ format: "der", type: "spki" }).toString("base64url");
const captureNonce = "a".repeat(64);

describe("site connection intent", () => {
  it("creates a short-lived tenant-bound intent without credentials", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const intents = new DynamoSiteConnectIntents({ send } as unknown as DynamoDBDocumentClient,
      "openapply-staging-site-sessions");
    const id = await intents.begin(candidate, "jobs.example.com", now);
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    const command = send.mock.calls[0]?.[0] as unknown as PutCommand;
    expect(command).toBeInstanceOf(PutCommand);
    expect(command.input.Item).toMatchObject({ pk: `CANDIDATE#${candidate}`, sk: `CONNECT#${id}`,
      state: "pending", expiresAtEpoch: now + 600, ttlEpoch: now + 86400 });
    expect(command.input.ConditionExpression).toContain("attribute_not_exists(pk)");
    expect(JSON.stringify(command.input.Item)).not.toMatch(/cookie|password|browserState/i);
  });

  it("keeps concurrent sandbox starts on one deletion-fenced intent", async () => {
    let row: Record<string, unknown> | undefined;
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetCommand) return row ? { Item: row } : {};
      if (!(command instanceof TransactWriteCommand)) throw new Error("Unexpected command");
      const [fence, write] = command.input.TransactItems ?? [];
      expect(fence?.ConditionCheck).toMatchObject({ TableName: "staging-ledger",
        Key: { pk: `CANDIDATE#${candidate}`, sk: "DELETED" } });
      if (row) throw new Error("already created");
      row = write?.Put?.Item;
      return {};
    });
    const intents = new DynamoSiteConnectIntents({ send } as never,
      "openapply-staging-site-sessions", "staging-ledger");
    const starts = await Promise.all([intents.beginSandbox(candidate, handoff, "jobs.example.test", now),
      intents.beginSandbox(candidate, handoff, "jobs.example.test", now)]);
    expect(starts[0]).toMatchObject({ handoffId: handoff, expiresAtEpoch: now + 600 });
    expect(starts[1]).toEqual(starts[0]);
  });

  it("reserves one successor only for the saved source and active artifact", async () => {
    let row: Record<string, unknown> | undefined;
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof GetCommand) return row ? { Item: row } : {};
      if (!(command instanceof TransactWriteCommand)) throw new Error("Unexpected command");
      const [deletion, source, session, replacement] = command.input.TransactItems ?? [];
      expect(deletion?.ConditionCheck?.Key?.sk).toBe("DELETED");
      expect(source?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({ ":saved": "saved", ":task": arn });
      expect(session?.ConditionCheck?.ExpressionAttributeValues).toMatchObject({ ":artifact": artifact, ":revision": 2 });
      if (row) throw new Error("already reserved");
      row = replacement?.Put?.Item;
      return {};
    });
    const siteHost = "jobs.example.com";
    const artifact = "00000000-0000-4000-8000-000000000003";
    const arn = "arn:aws:ecs:us-east-1:123456789012:task/reviewed/abc123";
    const source = { pk: `CANDIDATE#${candidate}`, sk: `CONNECT#${handoff}`, candidateId: candidate,
      handoffId: handoff, siteHost, state: "saved" as const, ownerTaskArn: arn, artifactId: artifact,
      createdAtEpoch: now - 100, expiresAtEpoch: now + 500, ttlEpoch: now + 86300 };
    const intents = new DynamoSiteConnectIntents({ send } as never,
      "openapply-staging-site-sessions", "staging-ledger");
    await expect(intents.beginSavedReplacement({ ...source, state: "saving" }, 2, now)).rejects.toThrow("unavailable");
    const [first, repeat] = await Promise.all([
      intents.beginSavedReplacement(source, 2, now), intents.beginSavedReplacement(source, 2, now + 1),
    ]);
    expect(first).toEqual(repeat);
    expect(first.handoffId).not.toBe(handoff);
    expect(first.restoreFrom).toEqual({ handoffId: handoff, artifactId: artifact, revision: 2 });
    await expect(intents.beginSavedReplacement(source, 3, now)).rejects.toThrow("unavailable");
  });

  it("checks candidate, handoff, host, one-time state and expiry on explicit consent", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const intents = new DynamoSiteConnectIntents({ send } as unknown as DynamoDBDocumentClient,
      "openapply-staging-site-sessions");
    await intents.consent(candidate, handoff, "jobs.example.com", now);
    const command = send.mock.calls[0]?.[0] as unknown as UpdateCommand;
    expect(command).toBeInstanceOf(UpdateCommand);
    expect(command.input.Key).toEqual({ pk: `CANDIDATE#${candidate}`, sk: `CONNECT#${handoff}` });
    expect(command.input.ConditionExpression).toContain("candidateId=:candidate");
    expect(command.input.ConditionExpression).toContain("handoffId=:handoff");
    expect(command.input.ConditionExpression).toContain("siteHost=:host");
    expect(command.input.ConditionExpression).toContain("#state=:pending");
    expect(command.input.ConditionExpression).toContain("expiresAtEpoch>:now");
    expect(command.input.ExpressionAttributeValues).toMatchObject({ ":candidate": candidate,
      ":handoff": handoff, ":host": "jobs.example.com" });
  });

  it("binds the exact ECS owner task once before consent", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const intents = new DynamoSiteConnectIntents({ send } as unknown as DynamoDBDocumentClient,
      "openapply-staging-site-sessions");
    const ownerTaskArn = "arn:aws:ecs:us-east-1:123456789012:task/reviewed/abc123";
    await intents.bindOwnerTask(candidate, handoff, ownerTaskArn,
      capturePublicKey, captureNonce, now);
    const command = send.mock.calls[0]?.[0] as unknown as UpdateCommand;
    expect(command.input.ConditionExpression).toContain("attribute_not_exists(ownerTaskArn)");
    expect(command.input.ConditionExpression).toContain("#state=:pending");
    expect(command.input.ConditionExpression).toContain("expiresAtEpoch>:now");
    expect(command.input.ExpressionAttributeValues).toMatchObject({ ":candidate": candidate,
      ":handoff": handoff, ":task": ownerTaskArn,
      ":key": capturePublicKey, ":nonce": captureNonce });
  });

  it("strongly reads only its candidate and refuses a foreign or expired intent", async () => {
    const row = { pk: `CANDIDATE#${candidate}`, sk: `CONNECT#${handoff}`, candidateId: candidate,
      handoffId: handoff, siteHost: "jobs.example.com", state: "consented",
      ownerTaskArn: "arn:aws:ecs:us-east-1:123456789012:task/reviewed/abc123",
      capturePublicKey, captureNonce,
      createdAtEpoch: now - 30, consentedAtEpoch: now - 10,
      expiresAtEpoch: now + 570, ttlEpoch: now + 86400 };
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand ? { Item: row } : {});
    const intents = new DynamoSiteConnectIntents({ send } as unknown as DynamoDBDocumentClient,
      "openapply-staging-site-sessions");
    expect((await intents.requireConsented(candidate, handoff, "jobs.example.com", now)).state)
      .toBe("consented");
    expect((send.mock.calls[0]?.[0] as GetCommand).input.ConsistentRead).toBe(true);
    await expect(intents.read(other, handoff)).rejects.toThrow("invalid");
    await expect(intents.requireConsented(candidate, handoff, "jobs.example.com", now + 570))
      .rejects.toThrow("unavailable");
    expect(send.mock.calls.every(call => call[0] instanceof GetCommand)).toBe(true);
  });

  it("indexes a reserved save and fences any late activation before purge", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const intents = new DynamoSiteConnectIntents({ send } as never,
      "openapply-staging-site-sessions");
    const artifact = "00000000-0000-4000-8000-000000000003";
    await intents.reserveSave(candidate, handoff, "jobs.example.com", artifact, now);
    await intents.beginAbortSave(candidate, handoff, artifact);
    await intents.completeAbortSave(candidate, handoff, artifact);
    const reserve = send.mock.calls[0]![0] as UpdateCommand;
    const abort = send.mock.calls[1]![0] as UpdateCommand;
    const complete = send.mock.calls[2]![0] as UpdateCommand;
    expect(reserve.input.ExpressionAttributeValues).toMatchObject({
      ":lifecycle": "SAVING", ":drain": 960 });
    expect(reserve.input.UpdateExpression).toContain("lifecycleDueEpoch=expiresAtEpoch+:drain");
    expect(abort.input.ConditionExpression).toContain("#state=:saving AND artifactId=:artifact");
    expect(complete.input.ConditionExpression).toContain("#state=:aborting AND artifactId=:artifact");
    expect(complete.input.UpdateExpression).toContain("REMOVE lifecycleState, lifecycleDueEpoch");
  });

  it("uses a bounded due index and durable cursor for interrupted saves", async () => {
    const pointer = { pk: `CANDIDATE#${candidate}`, sk: `CONNECT#${handoff}`,
      lifecycleState: "SAVING" as const, lifecycleDueEpoch: now };
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      ? { Item: { pk: "SWEEP#SITE_SAVE", sk: "STATE#SAVING", version: 2,
        cursor: pointer } } : command instanceof QueryCommand
        ? { Items: [], LastEvaluatedKey: pointer } : {});
    const intents = new DynamoSiteConnectIntents({ send } as never,
      "openapply-staging-site-sessions");
    expect(await intents.readSweepCursor()).toEqual({ version: 2, cursor: pointer });
    expect(await intents.listDueSaves(now, 25, pointer)).toEqual({ rows: [], cursor: pointer });
    await intents.advanceSweepCursor(2, pointer, now);
    const query = send.mock.calls[1]![0] as QueryCommand;
    const update = send.mock.calls[2]![0] as UpdateCommand;
    expect(query.input).toMatchObject({ IndexName: "LifecycleDueIndex", Limit: 25,
      ExclusiveStartKey: pointer });
    expect(update.input.ConditionExpression).toBe("#version=:prior");
    expect(update.input.ExpressionAttributeValues).toMatchObject({ ":prior": 2,
      ":next": 3, ":cursor": pointer });
  });

  it("marks saved only while the permanent deletion marker is absent", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const artifact = "00000000-0000-4000-8000-000000000003";
    const withoutFence = new DynamoSiteConnectIntents({ send } as never,
      "openapply-staging-site-sessions");
    await expect(withoutFence.markSaved(candidate, handoff, artifact,
      "jobs.example.com", 1, now))
      .rejects.toThrow("deletion fence table");
    expect(send).not.toHaveBeenCalled();
    const intents = new DynamoSiteConnectIntents({ send } as never,
      "openapply-staging-site-sessions", "openapply-staging-run-ledger");
    await intents.markSaved(candidate, handoff, artifact, "jobs.example.com", 1, now);
    const command = send.mock.calls[0]![0] as TransactWriteCommand;
    expect(command).toBeInstanceOf(TransactWriteCommand);
    expect(command.input.TransactItems?.[0]?.ConditionCheck).toMatchObject({
      TableName: "openapply-staging-run-ledger",
      Key: { pk: `CANDIDATE#${candidate}`, sk: "DELETED" } });
    expect(command.input.TransactItems?.[1]?.ConditionCheck?.ConditionExpression)
      .toContain("artifactId=:artifact AND revision=:revision");
    expect(command.input.TransactItems?.[2]?.Update?.ConditionExpression)
      .toContain("#state=:saving AND artifactId=:artifact");
  });
});

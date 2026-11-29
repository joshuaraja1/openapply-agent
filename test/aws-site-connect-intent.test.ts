import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { GetCommand, PutCommand, UpdateCommand,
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
});

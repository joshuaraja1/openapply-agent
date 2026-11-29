import { describe, expect, it, vi } from "vitest";
import { DeleteCommand, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoCandidateSiteSessionCleanup } from "../src/hosted/aws-candidate-site-session-cleanup.js";

const candidate = "11111111-1111-4111-8111-111111111111";
const pk = `CANDIDATE#${candidate}`;
const task = "arn:aws:ecs:us-east-1:123456789012:task/site-connect/abc123";
const marker = { pk, sk: "DELETED", candidateId: candidate, state: "pending" };

describe("candidate site-session deletion", () => {
  it("requires the durable deletion marker before stopping or removing rows", async () => {
    const send = vi.fn(async (_command: unknown) => ({}));
    const cleanup = new DynamoCandidateSiteSessionCleanup({ send } as never,
      "openapply-staging-site-sessions", "openapply-staging-run-ledger",
      { stopAndWait: vi.fn(async () => {}) });
    await expect(cleanup.stopCandidateSignInTasks(candidate)).rejects.toThrow("marker");
    await expect(cleanup.purgeMetadata(candidate)).rejects.toThrow("marker");
    expect(send.mock.calls.every(call => call[0] instanceof GetCommand)).toBe(true);
  });

  it("strongly reads all candidate handoffs and confirms each bound task stopped", async () => {
    const cursor = { pk, sk: "CONNECT#page1" };
    let page = 0;
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      ? { Item: marker } : command instanceof QueryCommand
        ? ++page === 1
          ? { Items: [{ pk, sk: "CONNECT#page1", state: "consented", ownerTaskArn: task }],
            LastEvaluatedKey: cursor }
          : { Items: [{ pk, sk: "CONNECT#saved", state: "saved", ownerTaskArn: task },
            { pk, sk: "SITE#jobs.example.com", state: "active" }] } : {});
    const stop = vi.fn(async () => {});
    const cleanup = new DynamoCandidateSiteSessionCleanup({ send } as never,
      "openapply-staging-site-sessions", "openapply-staging-run-ledger",
      { stopAndWait: stop });
    expect(await cleanup.stopCandidateSignInTasks(candidate)).toBe("stopped");
    expect(stop).toHaveBeenCalledExactlyOnceWith(candidate, task);
    const queries = send.mock.calls.map(call => call[0])
      .filter(value => value instanceof QueryCommand) as QueryCommand[];
    expect(queries).toHaveLength(2);
    expect(queries.every(value => value.input.ConsistentRead === true)).toBe(true);
    expect(queries[1]?.input.ExclusiveStartKey).toEqual(cursor);
  });

  it("purges candidate site rows in bounded retries after vault purge", async () => {
    let rows: Array<{ pk: string; sk: string }> = [
      { pk, sk: "CONNECT#one" }, { pk, sk: "SITE#jobs.example.com" }];
    const send = vi.fn(async (command: unknown) => command instanceof GetCommand
      ? { Item: marker } : command instanceof QueryCommand
        ? { Items: rows } : command instanceof DeleteCommand
          ? (rows = rows.filter(row => row.sk !== command.input.Key?.sk), {}) : {});
    const cleanup = new DynamoCandidateSiteSessionCleanup({ send } as never,
      "openapply-staging-site-sessions", "openapply-staging-run-ledger",
      { stopAndWait: vi.fn(async () => {}) });
    expect(await cleanup.purgeMetadata(candidate)).toBe(true);
    expect(rows).toEqual([]);
    expect(send.mock.calls.filter(call => call[0] instanceof DeleteCommand)).toHaveLength(2);
  });
});

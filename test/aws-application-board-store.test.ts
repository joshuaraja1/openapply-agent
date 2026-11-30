import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { DynamoApplicationBoardStore } from "../src/hosted/aws-application-board-store.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";

const candidateId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const leadId = "33333333-3333-4333-8333-333333333333";
const receiptId = "44444444-4444-4444-8444-444444444444";
const job = { provider: "greenhouse", employerId: "example", requisitionId: "123" };
const pk = `CANDIDATE#${candidateId}`;
const run = { pk, sk: `RUN#${runId}`, candidateId, runId, subjectId: "subject-a",
  leadId, job, jobKey: officialJobKey(job), createdAt: "2026-11-26T20:00:00.000Z" };
const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", jobKey: run.jobKey,
  canonicalUrl: "https://job-boards.greenhouse.io/example/jobs/123",
  provenance: { title: "Engineer", company: "Example" } };

function db(jobRow?: Record<string, unknown>, queryItems: Record<string, unknown>[] = [run]) {
  const send = vi.fn(async (command: GetCommand | QueryCommand) => {
    if (command instanceof QueryCommand) {
      expect(command.input.KeyConditionExpression).toBe("pk=:pk AND begins_with(sk,:prefix)");
      expect(command.input.ExpressionAttributeValues?.[":pk"]).toBe(pk);
      return { Items: queryItems };
    }
    const key = command.input.Key;
    if (key?.sk === "DELETED") return {};
    if (key?.sk === `DISPATCH#${runId}`) return {};
    if (key?.sk === run.jobKey) return { Item: jobRow };
    if (key?.sk === `CONSENT#${runId}`) return { Item: { state: "granted" } };
    if (key?.pk === `LEAD#${leadId}`) return { Item: lead };
    throw new Error("Unexpected ledger read");
  });
  return { send };
}

describe("tenant-scoped application board store", () => {
  it("does not describe a created run as submitted without an exact receipt", async () => {
    const client = db();
    const page = await new DynamoApplicationBoardStore(client as never,
      "openapply-staging-run-ledger").list(candidateId, "subject-a");
    expect(page.applications).toEqual([{ runId, createdAt: run.createdAt,
      state: "created", title: "Engineer", company: "Example",
      officialUrl: lead.canonicalUrl }]);
    expect(client.send).toHaveBeenCalled();
  });
  it("skips RUN-prefixed receipt rows instead of treating them as applications", async () => {
    const client = db(undefined, [{ pk, sk: `RUN#${runId}#RECEIPT#${"a".repeat(64)}` }, run]);
    const page = await new DynamoApplicationBoardStore(client as never,
      "openapply-staging-run-ledger").list(candidateId, "subject-a");
    expect(page.applications).toHaveLength(1);
    expect(page.applications[0]?.runId).toBe(runId);
  });
  it("calls a run confirmed only when its employer receipt row names that run", async () => {
    const client = db({ state: "confirmed", receiptArtifactId: receiptId,
      receiptSha256: "a".repeat(64), runId });
    const page = await new DynamoApplicationBoardStore(client as never,
      "openapply-staging-run-ledger").list(candidateId, "subject-a");
    expect(page.applications[0]?.state).toBe("confirmed");
  });
  it("rejects a foreign subject in a candidate partition", async () => {
    const client = db();
    const original = client.send;
    client.send = vi.fn(async (command: GetCommand | QueryCommand) => command instanceof QueryCommand
      ? { Items: [{ ...run, subjectId: "subject-b" }] } : original(command));
    await expect(new DynamoApplicationBoardStore(client as never,
      "openapply-staging-run-ledger").list(candidateId, "subject-a"))
      .rejects.toThrow("identity mismatch");
  });
});

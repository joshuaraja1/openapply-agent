import { describe, expect, it, vi } from "vitest";
import { BatchGetCommand, GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { verifiedOfficialLead } from "../src/cloud/official-lead-sync.js";
import { AwsSavedJobsStore, officialLeadSnapshotHash } from "../src/hosted/aws-saved-jobs-store.js";

const now = new Date("2026-11-27T12:00:00.000Z");
const candidateId = "91216845-7f44-5bd6-8357-885548676078";
const pk = `CANDIDATE#${candidateId}`;
const lead = verifiedOfficialLead({ provider: "greenhouse", boardToken: "acme", company: "Acme" }, {
  provider: "greenhouse", id: "greenhouse:acme:123",
  applicationUrl: "https://job-boards.greenhouse.io/acme/jobs/123",
  title: "Software Engineer", company: "Acme", descriptionText: "Build software.",
  location: "Remote", department: null, employmentType: null, workplaceType: null,
  compensation: null, sourceUrl: "https://boards-api.greenhouse.io",
  sourcePublishedAt: null, sourceUpdatedAt: null,
}, now);
const saved = { pk, sk: `JOB_CHOICE#${lead.leadId}`, candidateId,
  subjectId: "subject-a", leadId: lead.leadId, jobKey: lead.jobKey,
  sourceKey: lead.sourceKey, leadSnapshotHash: officialLeadSnapshotHash(lead),
  state: "saved", title: lead.provenance.title,
  company: lead.provenance.company, location: lead.provenance.location,
  provider: lead.job.provider, canonicalUrl: lead.canonicalUrl,
  updatedAt: now.toISOString() };

describe("AWS saved-job journal", () => {
  it("atomically conditions choice on live official lead and absent deletion marker", async () => {
    const send = vi.fn(async (_command: unknown): Promise<Record<string, unknown>> => ({}));
    const store = new AwsSavedJobsStore({ send } as never, "ledger");
    await store.choose(candidateId, "subject-a", lead, "save", now);
    const transaction = send.mock.calls[0]![0] as TransactWriteCommand;
    expect(transaction).toBeInstanceOf(TransactWriteCommand);
    expect(transaction.input.TransactItems).toHaveLength(3);
    expect(transaction.input.TransactItems?.[0]?.ConditionCheck?.Key).toEqual({ pk, sk: "DELETED" });
    expect(transaction.input.TransactItems?.[1]?.ConditionCheck?.Key).toEqual({
      pk: `LEAD#${lead.leadId}`, sk: "VERIFIED" });
    expect(transaction.input.TransactItems?.[1]?.ConditionCheck?.ConditionExpression)
      .toContain("expiresAt > :now");
    expect(transaction.input.TransactItems?.[1]?.ConditionCheck?.ConditionExpression)
      .toContain("provenance = :provenance");
    expect(transaction.input.TransactItems?.[1]?.ConditionCheck?.ConditionExpression)
      .toContain("verifiedAtEpoch = :verifiedEpoch");
    expect(transaction.input.TransactItems?.[1]?.ConditionCheck?.ExpressionAttributeValues)
      .toMatchObject({ ":provenance": lead.provenance, ":verifiedEpoch": lead.verifiedAtEpoch,
        ":jobIdentity": lead.job, ":expiry": lead.expiresAt });
    expect(transaction.input.TransactItems?.[2]?.Put?.Item).toMatchObject(saved);
    await expect(store.choose(candidateId, "subject-a", { ...lead, expiresAt: 0 }, "save", now))
      .rejects.toThrow("unavailable");
    await expect(store.choose(candidateId, "subject-a",
      { ...lead, verifiedAtEpoch: now.getTime() + 1 }, "save", now))
      .rejects.toThrow("unavailable");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rejects a changed lead between match and choice, and hides a changed saved snapshot", async () => {
    for (const provenance of [
      { title: "Different role" }, { location: "Chicago" },
      { descriptionText: "Changed requirements." },
    ]) {
      expect(officialLeadSnapshotHash({ ...lead,
        provenance: { ...lead.provenance, ...provenance } }))
        .not.toBe(saved.leadSnapshotHash);
    }
    expect(officialLeadSnapshotHash({ ...lead, verifiedAtEpoch: lead.verifiedAtEpoch + 1 }))
      .not.toBe(saved.leadSnapshotHash);
    const expandedProvenance = { ...lead.provenance, extraFutureField: "changed" };
    expect(officialLeadSnapshotHash({ ...lead, provenance: expandedProvenance }))
      .not.toBe(saved.leadSnapshotHash);
    expect(officialLeadSnapshotHash({ ...lead, job: {
      requisitionId: lead.job.requisitionId, employerId: lead.job.employerId,
      provider: lead.job.provider } })).toBe(saved.leadSnapshotHash);
    const changed = { ...lead, provenance: { ...lead.provenance,
      title: "Different role", location: "Chicago", descriptionText: "Changed requirements." } };
    const send = vi.fn(async (command: unknown): Promise<Record<string, unknown>> => {
      if (command instanceof TransactWriteCommand) {
        const condition = command.input.TransactItems?.[1]?.ConditionCheck;
        expect(condition?.ConditionExpression).toContain("provenance = :provenance");
        if (JSON.stringify(condition?.ExpressionAttributeValues?.[":provenance"])
          !== JSON.stringify(changed.provenance)) throw new Error("ConditionalCheckFailedException");
        return {};
      }
      if (command instanceof QueryCommand) return { Items: [saved] };
      if (command instanceof GetCommand) {
        return command.input.Key?.sk === "DELETED" ? { Item: undefined } : { Item: changed };
      }
      throw new Error("Unexpected command");
    });
    const store = new AwsSavedJobsStore({ send } as never, "ledger");
    await expect(store.choose(candidateId, "subject-a", lead, "save", now))
      .rejects.toThrow("ConditionalCheckFailedException");
    expect((await store.list(candidateId, "subject-a", undefined, now)).jobs[0])
      .toMatchObject({ available: false, officialUrl: null });
  });

  it("lists only owned rows and removes live links when the verified lead expires", async () => {
    const send = vi.fn(async (command: GetCommand | QueryCommand): Promise<Record<string, unknown>> => {
      if (command instanceof QueryCommand) return { Items: [saved] };
      if (command.input.Key?.sk === "DELETED") return { Item: undefined };
      return { Item: { ...lead, expiresAt: 0 } };
    });
    const store = new AwsSavedJobsStore({ send } as never, "ledger");
    const result = await store.list(candidateId, "subject-a", undefined, now);
    expect(result.jobs).toEqual([{ leadId: lead.leadId, title: saved.title,
      company: saved.company, location: "Remote", provider: "greenhouse",
      officialUrl: null, available: false }]);
    expect(result.nextCursor).toBeNull();
    send.mockImplementationOnce(async () => ({ Item: { pk, sk: "DELETED" } }));
    expect(await store.list(candidateId, "subject-a", undefined, now))
      .toEqual({ jobs: [], nextCursor: null });
  });

  it("rejects another subject's row and fences removal with a transaction", async () => {
    const send = vi.fn(async (command: unknown): Promise<Record<string, unknown>> => {
      if (command instanceof GetCommand) {
        return command.input.Key?.sk === "DELETED" ? { Item: undefined } : { Item: saved };
      }
      return {};
    });
    const store = new AwsSavedJobsStore({ send } as never, "ledger");
    await expect(store.dismissExisting(candidateId, "subject-b", lead.leadId, now))
      .rejects.toThrow("identity mismatch");
    expect(await store.dismissExisting(candidateId, "subject-a", lead.leadId, now)).toBe(true);
    const transaction = send.mock.calls.at(-1)![0] as TransactWriteCommand;
    expect(transaction.input.TransactItems?.[1]?.Update?.ConditionExpression)
      .toContain("subjectId=:subject");
  });

  it("reads dismissals only from the signed-in partition and fails closed on incomplete reads", async () => {
    const dismissed = { ...saved, state: "dismissed" };
    const send = vi.fn(async (command: unknown): Promise<Record<string, unknown>> => {
      if (command instanceof GetCommand) return { Item: undefined };
      if (command instanceof BatchGetCommand) return { Responses: { ledger: [dismissed] } };
      throw new Error("Unexpected command");
    });
    const store = new AwsSavedJobsStore({ send } as never, "ledger");
    expect(await store.dismissedLeadIds(candidateId, "subject-a", [lead.leadId]))
      .toEqual(new Set([lead.leadId]));
    const batch = send.mock.calls.find(call => call[0] instanceof BatchGetCommand)![0] as BatchGetCommand;
    expect(batch.input.RequestItems?.ledger?.Keys).toEqual([{ pk, sk: `JOB_CHOICE#${lead.leadId}` }]);
    send.mockImplementationOnce(async () => ({ Item: undefined }));
    send.mockImplementationOnce(async () => ({ Responses: { ledger: [
      { ...dismissed, subjectId: "subject-b" }] } }));
    await expect(store.dismissedLeadIds(candidateId, "subject-a", [lead.leadId]))
      .rejects.toThrow("identity mismatch");
  });
});

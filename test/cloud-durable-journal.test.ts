import { describe, expect, it } from "vitest";
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand,
  type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DurableApplicationJournal, officialJobKey } from "../src/cloud/durable-journal.js";

const candidateId = "4fd29cf4-edda-4e66-9440-172c167bb0aa";
const firstRun = "621e5016-1649-43b2-b97c-79219a9ac703";
const secondRun = "c7f715df-0f49-4be7-a529-40c8ca660f92";
const job = { provider: "Greenhouse", employerId: "acme", requisitionId: "12345" };
const receiptDigest = "a".repeat(64);

function conflict(): never {
  const error = new Error("conditional write rejected");
  error.name = "TransactionCanceledException";
  Object.assign(error, { CancellationReasons: [{ Code: "ConditionalCheckFailed" }] });
  throw error;
}

/** Minimal atomic DynamoDB behavior for the lease and journal commands. */
class LedgerMemory {
  readonly items = new Map<string, Record<string, unknown>>();
  now = 1_800_000_000;
  key(pk: unknown, sk: unknown): string { return `${pk}|${sk}`; }
  async send(command: unknown): Promise<{ Item?: Record<string, unknown> }> {
    if (command instanceof GetCommand) {
      const input = command.input;
      const item = this.items.get(this.key(input.Key?.pk, input.Key?.sk));
      return item ? { Item: item } : {};
    }
    if (command instanceof PutCommand) {
      const input = command.input;
      const item = input.Item as Record<string, unknown>;
      const key = this.key(item.pk, item.sk);
      if (this.items.has(key)) conflict();
      this.items.set(key, item);
      return {};
    }
    if (command instanceof DeleteCommand) {
      const input = command.input;
      const key = this.key(input.Key?.pk, input.Key?.sk);
      const item = this.items.get(key);
      if (item?.ownerToken !== input.ExpressionAttributeValues?.[":token"]) conflict();
      this.items.delete(key);
      return {};
    }
    if (!(command instanceof TransactWriteCommand)) throw new Error("Unexpected command");
    const actions = command.input.TransactItems ?? [];
    // Check every condition before applying any write, as a transaction does.
    for (const action of actions) {
      if (action.ConditionCheck) {
        const { Key, ConditionExpression, ExpressionAttributeValues: values } = action.ConditionCheck;
        const item = this.items.get(this.key(Key?.pk, Key?.sk));
        if (String(Key?.sk).startsWith("DISPATCH_CONTROL")) {
          if (item && item.paused !== values?.[":resumed"]) conflict();
        } else if (ConditionExpression === "attribute_not_exists(pk)") {
          if (item) conflict();
        } else if (String(Key?.sk).startsWith("PROVIDER_INPUTS_CURRENT#")) {
          if (!item || item.attestationId !== values?.[":attestation"]
            || item.formFingerprint !== values?.[":form"]) conflict();
        } else if (String(Key?.sk).startsWith("PROVIDER_INPUTS#")) {
          if (!item || item.state !== values?.[":attested"]
            || item.candidateId !== values?.[":candidate"]
            || item.runId !== values?.[":run"]
            || item.jobKey !== values?.[":job"]
            || item.leadId !== values?.[":lead"]
            || item.leaseToken !== values?.[":token"]
            || item.consentVersion !== values?.[":version"]
            || item.formFingerprint !== values?.[":form"]
            || item.materialsSha256 !== values?.[":digest"]
            || item.postUrl !== values?.[":post"]
            || item.expiresAtEpoch !== values?.[":expiry"]
            || Number(item.expiresAtEpoch) <= Number(values?.[":now"])) conflict();
        } else if (String(Key?.sk).startsWith("REAL_SUBMISSION_PERMIT#")
          && ConditionExpression?.includes("approvedAtEpoch")) {
          if (!item || item.state !== values?.[":approved"]
            || item.candidateId !== values?.[":candidate"]
            || item.runId !== values?.[":run"]
            || item.jobKey !== values?.[":job"] || item.leadId !== values?.[":lead"]
            || item.consentVersion !== values?.[":version"]
            || item.reviewedPostingUrl !== values?.[":url"]
            || item.reviewedLeadFingerprint !== values?.[":fingerprint"]
            || item.taskDefinitionArn !== values?.[":task"]
            || item.approvedBy !== values?.[":reviewer"]
            || item.approvedAtEpoch !== values?.[":approvedAt"]
            || item.expiresAtEpoch !== values?.[":permitExpiry"]
            || Number(item.approvedAtEpoch) > Number(values?.[":now"])
            || Number(item.expiresAtEpoch) <= Number(values?.[":now"])) conflict();
        } else if (String(Key?.sk).startsWith("REVIEWED_FORM_ACTION#")) {
          if (!item || item.state !== values?.[":reviewed"]
            || item.candidateId !== values?.[":candidate"]
            || item.runId !== values?.[":run"]
            || item.jobKey !== values?.[":job"] || item.leadId !== values?.[":lead"]
            || item.ownerToken !== values?.[":token"]
            || item.consentVersion !== values?.[":version"]
            || item.postUrl !== values?.[":post"]
            || item.reviewedLeadFingerprint !== values?.[":fingerprint"]
            || item.taskDefinitionArn !== values?.[":task"]
            || Number(item.reviewedAtEpoch) > Number(values?.[":now"])
            || Number(item.expiresAtEpoch) <= Number(values?.[":now"])) conflict();
        } else if (Key?.sk === "VERIFIED") {
          if (!item || item.status !== values?.[":open"]
            || item.leadId !== values?.[":lead"]
            || item.jobKey !== values?.[":job"]
            || item.canonicalUrl !== values?.[":url"]
            || item.sourceKey !== values?.[":source"]
            || JSON.stringify(item.provenance) !== JSON.stringify(values?.[":provenance"])
            || item.verifiedAtEpoch !== values?.[":verified"]
            || item.embeddedApplicationUrl !== undefined
            || Number(item.expiresAt) <= Number(values?.[":now"])) conflict();
        } else if (String(Key?.sk).startsWith("TASK#")) {
          if (!item || item.candidateId !== values?.[":candidate"]
            || item.runId !== values?.[":run"] || item.state !== values?.[":started"]
            || item.realSubmission !== values?.[":real"]
            || item.taskDefinitionArn !== values?.[":task"]) conflict();
        } else if (String(Key?.sk).startsWith("DISPATCH#")) {
          if (!item || item.candidateId !== values?.[":candidate"]
            || item.runId !== values?.[":run"] || item.state !== values?.[":launched"]) conflict();
        } else if (String(Key?.sk).startsWith("RUN#")
          || String(Key?.sk).startsWith("REAL_SUBMISSION_PERMIT#")) {
          if (!item || item.candidateId !== values?.[":candidate"]
            || item.runId !== (values?.[":runId"] ?? values?.[":run"])
            || item.consentVersion !== values?.[":version"]
            || item.jobKey !== values?.[":job"]
            || (values?.[":lead"] !== undefined && item.leadId !== values?.[":lead"])
            || (String(Key?.sk).startsWith("REAL_SUBMISSION_PERMIT#")
              && item.state !== values?.[":approved"])) conflict();
        } else if (String(Key?.sk).startsWith("CONSENT#")) {
          if (!item || item.runId !== values?.[":runId"] || item.version !== values?.[":version"]
            || item.state !== values?.[":granted"]) conflict();
        } else if (!item || item.ownerToken !== values?.[":token"]
          || (values?.[":runId"] !== undefined && item.runId !== values?.[":runId"])
          || Number(item.expiresAt) <= Number(values?.[":now"])) {
          conflict();
        }
      }
      if (action.Put) {
        const { Item, ExpressionAttributeValues: values } = action.Put;
        const item = Item as Record<string, unknown>;
        const existing = this.items.get(this.key(item.pk, item.sk));
        if (existing && (item.sk !== "LEASE" || Number(existing.expiresAt) > Number(values?.[":now"]))) conflict();
      }
      if (action.Update) {
        const { Key, ExpressionAttributeValues: values } = action.Update;
        const existing = this.items.get(this.key(Key?.pk, Key?.sk));
        if (String(Key?.sk).startsWith("CONSENT#")) {
          if (values?.[":revoked"] !== undefined) {
            if (!existing || existing.version !== values?.[":version"] || existing.state !== "granted") conflict();
          } else if (existing && Number(existing.version) >= Number(values?.[":version"])) conflict();
        } else if (!existing) conflict();
        else if (Key?.sk === "LEASE") {
          if (existing.ownerToken !== values?.[":token"] || Number(existing.expiresAt) <= Number(values?.[":now"])) conflict();
        } else if (action.Update.UpdateExpression?.includes("syntheticClickAttempts")) {
          if (existing.state !== "submit_intent" || existing.ownerToken !== values?.[":token"]
            || existing.runId !== values?.[":runId"] || existing.syntheticClickAttempts !== undefined) conflict();
        } else if (!action.Update.UpdateExpression?.includes(":confirmed")) {
          if (existing.state !== "submit_intent" || existing.ownerToken !== values?.[":token"]) conflict();
        } else if (!(["submit_intent", "uncertain"].includes(String(existing.state)))
          || existing.receiptSha256 || existing.receiptArtifactId !== values?.[":artifact"]
          || (values?.[":runId"] !== undefined && existing.runId !== values?.[":runId"])
          || (values?.[":version"] !== undefined && existing.consentVersion !== values?.[":version"])) conflict();
      }
    }
    for (const action of actions) {
      if (action.Put) {
        const item = action.Put.Item as Record<string, unknown>;
        this.items.set(this.key(item.pk, item.sk), item);
      }
      if (action.Update) {
        const { Key, ExpressionAttributeValues: values } = action.Update;
        const item: Record<string, unknown> = this.items.get(this.key(Key?.pk, Key?.sk))
          ?? { pk: Key?.pk, sk: Key?.sk };
        if (String(Key?.sk).startsWith("CONSENT#")) {
          if (values?.[":revoked"] !== undefined) item.state = "revoked";
          else {
            item.runId = values?.[":runId"];
            item.version = values?.[":version"];
            item.state = "granted";
          }
        } else if (Key?.sk === "LEASE") item.expiresAt = values?.[":expiresAt"];
        else if (action.Update.UpdateExpression?.includes("syntheticClickAttempts")) {
          item.syntheticClickAttempts = values?.[":one"];
        }
        else if (!action.Update.UpdateExpression?.includes(":confirmed")) item.state = "uncertain";
        else {
          item.state = "confirmed";
          item.receiptArtifactId = values?.[":artifact"];
          item.receiptSha256 = values?.[":digest"];
        }
        this.items.set(this.key(Key?.pk, Key?.sk), item);
      }
    }
    return {};
  }
  journal(): DurableApplicationJournal {
    return new DurableApplicationJournal(this as unknown as DynamoDBDocumentClient, "staging-ledger",
      () => this.now * 1000);
  }
}

describe("durable cloud application journal", () => {
  it("binds a Greenhouse submit intent to committed current owner materials atomically", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const leadId = "42e00652-c455-4b15-927d-a7875df1e75b";
    const attestationId = "86c64c54-9b3a-42c2-b949-a4b12ea645dc";
    const binding = { attestationId, leadId, formFingerprint: "a".repeat(64),
      materialsSha256: "b".repeat(64), postUrl: "https://boards.greenhouse.io/acme/jobs/12345",
      expiresAtEpoch: db.now + 300 };
    const review = { reviewedPostingUrl: binding.postUrl,
      reviewedLeadFingerprint: "c".repeat(64),
      taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7",
      approvedBy: "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh",
      approvedAtEpoch: db.now - 10, permitExpiresAtEpoch: db.now + 300,
      sourceKey: `SOURCE#${"d".repeat(64)}`,
      provenance: { kind: "official-ats-api", provider: "greenhouse", title: "Engineer" },
      verifiedAtEpoch: db.now - 30 };
    const pk = `CANDIDATE#${candidateId}`;
    expect(await journal.grantConsent(candidateId, firstRun, 1)).toBe(true);
    const token = await journal.acquireLease(candidateId, firstRun);
    expect(token).toBeTruthy();
    db.items.set(db.key(pk, `RUN#${firstRun}`), { pk, sk: `RUN#${firstRun}`,
      candidateId, runId: firstRun, jobKey: officialJobKey(job), leadId, consentVersion: 1 });
    const taskKey = db.key(pk, `TASK#${firstRun}`);
    const task = { pk, sk: `TASK#${firstRun}`, candidateId, runId: firstRun,
      state: "started", realSubmission: true, taskDefinitionArn: review.taskDefinitionArn };
    db.items.set(taskKey, task);
    const dispatchKey = db.key(pk, `DISPATCH#${firstRun}`);
    const dispatch = { pk, sk: `DISPATCH#${firstRun}`, candidateId, runId: firstRun,
      state: "launched" };
    db.items.set(dispatchKey, dispatch);
    const permitKey = db.key(pk, `REAL_SUBMISSION_PERMIT#${firstRun}`);
    const permit = { pk, sk: `REAL_SUBMISSION_PERMIT#${firstRun}`,
      state: "approved", candidateId, runId: firstRun, jobKey: officialJobKey(job),
      leadId, consentVersion: 1, approvedAtEpoch: review.approvedAtEpoch,
      expiresAtEpoch: review.permitExpiresAtEpoch,
      reviewedPostingUrl: review.reviewedPostingUrl,
      reviewedLeadFingerprint: review.reviewedLeadFingerprint,
      taskDefinitionArn: review.taskDefinitionArn, approvedBy: review.approvedBy };
    db.items.set(permitKey, permit);
    const actionKey = db.key(pk, `REVIEWED_FORM_ACTION#${firstRun}`);
    const action = { pk, sk: `REVIEWED_FORM_ACTION#${firstRun}`,
      state: "reviewed", candidateId, runId: firstRun, jobKey: officialJobKey(job),
      leadId, ownerToken: token, consentVersion: 1, postUrl: binding.postUrl,
      reviewedLeadFingerprint: review.reviewedLeadFingerprint,
      taskDefinitionArn: review.taskDefinitionArn,
      reviewedAtEpoch: db.now - 5, expiresAtEpoch: db.now + 300 };
    db.items.set(actionKey, action);
    const leadKey = db.key(`LEAD#${leadId}`, "VERIFIED");
    const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", status: "open",
      leadId, jobKey: officialJobKey(job), expiresAt: db.now + 300,
      canonicalUrl: review.reviewedPostingUrl, sourceKey: review.sourceKey,
      provenance: review.provenance, verifiedAtEpoch: review.verifiedAtEpoch };
    db.items.set(leadKey, lead);
    const pointerKey = db.key(pk, `PROVIDER_INPUTS_CURRENT#${firstRun}`);
    db.items.set(pointerKey, { pk, sk: `PROVIDER_INPUTS_CURRENT#${firstRun}`,
      attestationId, formFingerprint: binding.formFingerprint });
    db.items.set(db.key(pk, `PROVIDER_INPUTS#${firstRun}#${attestationId}`), {
      pk, sk: `PROVIDER_INPUTS#${firstRun}#${attestationId}`, state: "attested",
      candidateId, runId: firstRun, jobKey: officialJobKey(job), leadId,
      leaseToken: token, consentVersion: 1,
      formFingerprint: binding.formFingerprint, materialsSha256: binding.materialsSha256,
      postUrl: binding.postUrl, expiresAtEpoch: binding.expiresAtEpoch,
    });
    db.items.set(pointerKey, { pk, sk: `PROVIDER_INPUTS_CURRENT#${firstRun}`,
      attestationId, formFingerprint: "c".repeat(64) });
    expect(await journal.beginSubmissionWithMaterials(candidateId, token!, firstRun, 1,
      job, binding, review)).toBeNull();
    expect(db.items.has(db.key(pk, officialJobKey(job)))).toBe(false);
    db.items.set(permitKey, { ...permit, expiresAtEpoch: db.now });
    expect(await journal.beginSubmissionWithMaterials(candidateId, token!, firstRun, 1,
      job, binding, review)).toBeNull();
    db.items.set(permitKey, permit);
    db.items.set(actionKey, { ...action, postUrl: "https://wrong.example/job" });
    expect(await journal.beginSubmissionWithMaterials(candidateId, token!, firstRun, 1,
      job, binding, review)).toBeNull();
    db.items.set(actionKey, action);
    db.items.set(leadKey, { ...lead, status: "closed" });
    expect(await journal.beginSubmissionWithMaterials(candidateId, token!, firstRun, 1,
      job, binding, review)).toBeNull();
    db.items.set(leadKey, lead);
    // A refresh or operator edit after the broker's strong read must fail the
    // final atomic intent even when the job key and expiry remain unchanged.
    for (const [key, changed, original] of [
      [leadKey, { ...lead, provenance: { ...lead.provenance, title: "Changed" } }, lead],
      [leadKey, { ...lead, canonicalUrl: "https://boards.greenhouse.io/acme/jobs/other" }, lead],
      [permitKey, { ...permit, reviewedLeadFingerprint: "e".repeat(64) }, permit],
      [permitKey, { ...permit, approvedBy: "arn:aws:iam::123456789012:user/other" }, permit],
      [actionKey, { ...action, taskDefinitionArn: review.taskDefinitionArn.replace(":7", ":8") }, action],
      [taskKey, { ...task, state: "stopped" }, task],
      [dispatchKey, { ...dispatch, state: "blocked" }, dispatch],
    ] as const) {
      db.items.set(key, changed);
      expect(await journal.beginSubmissionWithMaterials(candidateId, token!,
        firstRun, 1, job, binding, review)).toBeNull();
      db.items.set(key, original);
    }
    db.items.set(pointerKey, { pk, sk: `PROVIDER_INPUTS_CURRENT#${firstRun}`,
      attestationId, formFingerprint: binding.formFingerprint });
    const receipt = await journal.beginSubmissionWithMaterials(candidateId, token!,
      firstRun, 1, job, binding, review);
    expect(receipt).toBeTruthy();
    expect(db.items.get(db.key(pk, officialJobKey(job)))?.providerAttestationId)
      .toBe(attestationId);
    expect(await journal.beginSubmissionWithMaterials(candidateId, token!, firstRun, 1,
      job, binding, review)).toBeNull();
  });
  it("derives one exact-job key across run IDs and separates distinct requisitions", () => {
    expect(officialJobKey(job)).toBe(officialJobKey({ ...job, provider: "greenhouse" }));
    expect(officialJobKey(job)).not.toBe(officialJobKey({ ...job, requisitionId: "12346" }));
  });

  it("grants only one live lease and rejects an expired owner's renewal", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const [a, b] = await Promise.all([
      journal.acquireLease(candidateId, firstRun), journal.acquireLease(candidateId, secondRun),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    db.now += 121;
    const next = await journal.acquireLease(candidateId, secondRun);
    expect(next).toBeTruthy();
    expect(await journal.renewLease(candidateId, a!)).toBe(false);
    expect(await journal.renewLease(candidateId, next!)).toBe(true);
  });

  it("uses one candidate partition across UUID case for lease and submit intent", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const upper = candidateId.toUpperCase();
    const first = (await journal.acquireLease(candidateId, firstRun))!;
    expect(await journal.grantConsent(upper, firstRun, 1)).toBe(true);
    expect(await journal.acquireLease(upper, secondRun)).toBeNull();
    expect(await journal.beginSubmission(upper, first, firstRun, 1, job)).toBeTruthy();
    expect(await journal.beginSubmission(candidateId, first, firstRun, 1, job)).toBeNull();
    expect(await journal.submissionStatus(upper, job)).toBe("needs_reconciliation");
    expect(db.items.has(db.key(`CANDIDATE#${upper}`, officialJobKey(job)))).toBe(false);
  });

  it("blocks new submit intent while paused and preserves duplicate protection after resume", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const token = (await journal.acquireLease(candidateId, firstRun))!;
    expect(await journal.grantConsent(candidateId, firstRun, 1)).toBe(true);
    const control = db.key(`CANDIDATE#${candidateId}`, `DISPATCH_CONTROL#${firstRun}`);
    db.items.set(control, { paused: true });
    expect(await journal.beginSubmission(candidateId, token, firstRun, 1, job)).toBeNull();
    expect(await journal.submissionStatus(candidateId, job)).toBe("not_started");
    db.items.set(control, { paused: false });
    const restarted = db.journal();
    expect(await restarted.beginSubmission(candidateId, token, firstRun, 1, job)).toBeTruthy();
    expect(await restarted.beginSubmission(candidateId, token, firstRun, 1, job)).toBeNull();
  });

  it("keeps intent after a crash, including a new run ID, and never grants another click", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const first = (await journal.acquireLease(candidateId, firstRun))!;
    expect(await journal.grantConsent(candidateId, firstRun, 1)).toBe(true);
    expect(await journal.beginSubmission(candidateId, first, firstRun, 1, job)).toBeTruthy();
    expect(await journal.beginSubmission(candidateId, first, firstRun, 1, job)).toBeNull();
    expect(await journal.submissionStatus(candidateId, job)).toBe("needs_reconciliation");
    expect((await journal.readSubmission(candidateId, job)).receiptArtifactId).toBeTruthy();
    db.now += 121;
    const next = (await journal.acquireLease(candidateId, secondRun))!;
    expect(await journal.grantConsent(candidateId, secondRun, 2)).toBe(true);
    expect(await journal.beginSubmission(candidateId, next, secondRun, 2, job)).toBeNull();
    const stored = db.items.get(db.key(`CANDIDATE#${candidateId}`, officialJobKey(job)));
    expect(stored?.expiresAt).toBeUndefined();
  });

  it("grants only one durable synthetic final click per exact job and isolates candidates", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const fixture = { provider: "synthetic", employerId: "fixture", requisitionId: "alpha" };
    const otherCandidate = "11111111-1111-4111-8111-111111111111";
    const first = (await journal.acquireLease(candidateId, firstRun))!;
    const other = (await journal.acquireLease(otherCandidate, secondRun))!;
    await journal.grantConsent(candidateId, firstRun, 1);
    await journal.grantConsent(otherCandidate, secondRun, 1);
    await journal.beginSubmission(candidateId, first, firstRun, 1, fixture);
    await journal.beginSubmission(otherCandidate, other, secondRun, 1, fixture);
    expect(await journal.recordSyntheticFinalClick(candidateId, first, firstRun, 1, fixture)).toBe(true);
    expect(await journal.recordSyntheticFinalClick(candidateId, first, firstRun, 1, fixture)).toBe(false);
    expect(await journal.recordSyntheticFinalClick(otherCandidate, other, secondRun, 1, fixture)).toBe(true);
    expect(await journal.readSyntheticClickAttempts(candidateId, fixture)).toBe(1);
    expect(await journal.readSyntheticClickAttempts(otherCandidate, fixture)).toBe(1);
    expect(await journal.readSyntheticClickAttempts(candidateId, { ...fixture, requisitionId: "beta" }))
      .toBe(0);
    await expect(journal.recordSyntheticFinalClick(candidateId, first, firstRun, 1, job))
      .rejects.toThrow("fixture job");
  });

  it("denies a synthetic click after intent if consent or lease expired", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const fixture = { provider: "synthetic", employerId: "fixture", requisitionId: "alpha" };
    const token = (await journal.acquireLease(candidateId, firstRun))!;
    await journal.grantConsent(candidateId, firstRun, 1);
    await journal.beginSubmission(candidateId, token, firstRun, 1, fixture);
    await journal.revokeConsent(candidateId, firstRun, 1);
    expect(await journal.recordSyntheticFinalClick(candidateId, token, firstRun, 1, fixture)).toBe(false);
    expect(await journal.readSyntheticClickAttempts(candidateId, fixture)).toBe(0);
  });

  it("allows receipt confirmation after recovery but never overwrites a confirmed receipt", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const first = (await journal.acquireLease(candidateId, firstRun))!;
    await journal.grantConsent(candidateId, firstRun, 1);
    const artifactId = (await journal.beginSubmission(candidateId, first, firstRun, 1, job))!;
    db.now += 121;
    const next = (await journal.acquireLease(candidateId, secondRun))!;
    expect(await journal.confirmAfterVerification(candidateId, next, job,
      { artifactId, sha256: receiptDigest })).toBe(true);
    expect(await journal.submissionStatus(candidateId, job)).toBe("confirmed");
    expect(await journal.readSubmission(candidateId, job)).toEqual({ status: "confirmed",
      receiptArtifactId: artifactId, receiptSha256: receiptDigest, runId: firstRun });
    expect(await journal.confirmAfterVerification(candidateId, next, job,
      { artifactId, sha256: receiptDigest })).toBe(false);
    expect(await journal.beginSubmission(candidateId, next, secondRun, 1, job)).toBeNull();
  });

  it("trusted confirmation atomically fences consent, original run, lease, and reserved receipt", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const seedTrustRows = (memory: LedgerMemory) => {
      const pk = `CANDIDATE#${candidateId}`;
      const common = { pk, candidateId, runId: firstRun, consentVersion: 1,
        jobKey: officialJobKey(job) };
      memory.items.set(memory.key(pk, `RUN#${firstRun}`),
        { ...common, sk: `RUN#${firstRun}` });
      memory.items.set(memory.key(pk, `REAL_SUBMISSION_PERMIT#${firstRun}`),
        { ...common, sk: `REAL_SUBMISSION_PERMIT#${firstRun}`, state: "approved",
          expiresAtEpoch: memory.now - 1 });
    };
    seedTrustRows(db);
    const token = (await journal.acquireLease(candidateId, firstRun))!;
    await journal.grantConsent(candidateId, firstRun, 1);
    const artifactId = (await journal.beginSubmission(candidateId, token, firstRun, 1, job))!;
    expect((await journal.readSubmission(candidateId, job)).runId).toBe(firstRun);
    expect(await journal.confirmTrustedReceipt(candidateId, token, firstRun, 1, job,
      { artifactId: secondRun, sha256: receiptDigest })).toBe(false);
    expect(await journal.confirmTrustedReceipt(candidateId, token, secondRun, 1, job,
      { artifactId, sha256: receiptDigest })).toBe(false);
    await journal.revokeConsent(candidateId, firstRun, 1);
    expect(await journal.confirmTrustedReceipt(candidateId, token, firstRun, 1, job,
      { artifactId, sha256: receiptDigest })).toBe(false);
    await journal.grantConsent(candidateId, firstRun, 2);
    expect(await journal.confirmTrustedReceipt(candidateId, token, firstRun, 2, job,
      { artifactId, sha256: receiptDigest })).toBe(false);

    const fresh = new LedgerMemory();
    seedTrustRows(fresh);
    const trusted = fresh.journal();
    const freshToken = (await trusted.acquireLease(candidateId, firstRun))!;
    await trusted.grantConsent(candidateId, firstRun, 1);
    const reserved = (await trusted.beginSubmission(candidateId, freshToken, firstRun, 1, job))!;
    const pk = `CANDIDATE#${candidateId}`;
    const permitKey = fresh.key(pk, `REAL_SUBMISSION_PERMIT#${firstRun}`);
    const runKey = fresh.key(pk, `RUN#${firstRun}`);
    const permit = fresh.items.get(permitKey)!;
    const run = fresh.items.get(runKey)!;
    fresh.items.delete(permitKey);
    expect(await trusted.confirmTrustedReceipt(candidateId, freshToken, firstRun, 1, job,
      { artifactId: reserved, sha256: receiptDigest })).toBe(false);
    fresh.items.set(permitKey, permit);
    fresh.items.delete(runKey);
    expect(await trusted.confirmTrustedReceipt(candidateId, freshToken, firstRun, 1, job,
      { artifactId: reserved, sha256: receiptDigest })).toBe(false);
    fresh.items.set(runKey, run);
    expect(await trusted.confirmTrustedReceipt(candidateId, freshToken, firstRun, 1, job,
      { artifactId: reserved, sha256: receiptDigest })).toBe(true);
    expect(await trusted.confirmTrustedReceipt(candidateId, freshToken, firstRun, 1, job,
      { artifactId: reserved, sha256: receiptDigest })).toBe(false);
  });

  it("holds an ambiguous click for reconciliation and blocks old queued runs after deletion", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const token = (await journal.acquireLease(candidateId, firstRun))!;
    await journal.grantConsent(candidateId, firstRun, 1);
    await journal.beginSubmission(candidateId, token, firstRun, 1, job);
    await journal.markUncertain(candidateId, token, job);
    expect(await journal.submissionStatus(candidateId, job)).toBe("needs_reconciliation");
    await journal.tombstoneCandidate(candidateId);
    db.now += 121;
    expect(await journal.acquireLease(candidateId, secondRun)).toBeNull();
    expect(await journal.beginSubmission(candidateId, token, firstRun, 1,
      { ...job, requisitionId: "other" })).toBeNull();
  });

  it("blocks a queued uppercase candidate ID after a lowercase deletion tombstone", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    await journal.tombstoneCandidate(candidateId);
    expect(await journal.acquireLease(candidateId.toUpperCase(), secondRun)).toBeNull();
    expect(db.items.has(db.key(`CANDIDATE#${candidateId.toUpperCase()}`, "DELETED"))).toBe(false);
  });

  it("fences a revoked consent before intent and requires a new version and run", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const token = (await journal.acquireLease(candidateId, firstRun))!;
    expect(await journal.grantConsent(candidateId.toUpperCase(), firstRun.toUpperCase(), 1)).toBe(true);
    expect(await journal.revokeConsent(candidateId, firstRun, 1)).toBe(true);
    expect(await journal.beginSubmission(candidateId, token, firstRun, 1, job)).toBeNull();
    expect(await journal.submissionStatus(candidateId, job)).toBe("not_started");
    expect(await journal.grantConsent(candidateId, firstRun, 1)).toBe(false);
    expect(await journal.grantConsent(candidateId, secondRun, 2)).toBe(true);
    expect(await journal.beginSubmission(candidateId, token, firstRun, 1, job)).toBeNull();
    await journal.releaseLease(candidateId, token);
    const newToken = (await journal.acquireLease(candidateId.toUpperCase(), secondRun))!;
    expect(await journal.beginSubmission(candidateId, newToken, secondRun, 2, job)).toBeTruthy();
    expect(await journal.beginSubmission(candidateId.toUpperCase(), newToken, secondRun.toUpperCase(), 2, job))
      .toBeNull();
  });

  it("does not let an old consent epoch start a different job after a new grant", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    const token = (await journal.acquireLease(candidateId, firstRun))!;
    await journal.grantConsent(candidateId, firstRun, 1);
    await journal.grantConsent(candidateId, firstRun, 2);
    expect(await journal.beginSubmission(candidateId, token, firstRun, 1, job)).toBeNull();
    expect(await journal.beginSubmission(candidateId, token, firstRun, 2, job)).toBeTruthy();
  });

  it("keeps simultaneous jobs' consent independent", async () => {
    const db = new LedgerMemory();
    const journal = db.journal();
    expect(await journal.grantConsent(candidateId, firstRun, 1)).toBe(true);
    expect(await journal.grantConsent(candidateId, secondRun, 1)).toBe(true);
    expect(await journal.revokeConsent(candidateId, firstRun, 1)).toBe(true);
    const token = (await journal.acquireLease(candidateId, secondRun))!;
    expect(await journal.beginSubmission(candidateId, token, secondRun, 1,
      { ...job, requisitionId: "second" })).toBeTruthy();
    expect(db.items.get(db.key(`CANDIDATE#${candidateId}`, `CONSENT#${firstRun}`))?.state)
      .toBe("revoked");
    expect(db.items.get(db.key(`CANDIDATE#${candidateId}`, `CONSENT#${secondRun}`))?.state)
      .toBe("granted");
  });

  it("does not disguise a DynamoDB transaction failure as a duplicate", async () => {
    const client = { send: async () => {
      const error = new Error("capacity failure");
      error.name = "TransactionCanceledException";
      Object.assign(error, { CancellationReasons: [{ Code: "ProvisionedThroughputExceeded" }] });
      throw error;
    } } as unknown as DynamoDBDocumentClient;
    const journal = new DurableApplicationJournal(client, "staging-ledger");
    await expect(journal.acquireLease(candidateId, firstRun)).rejects.toThrow("capacity failure");
  });
});

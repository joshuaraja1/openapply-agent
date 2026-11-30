import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { greenhouseFormFingerprint } from "../src/browser/greenhouse-question-snapshot.js";
import { createAwsTrustedOwnerMaterialService,
  type AwsTrustedOwnerMaterialConfig } from "../src/cloud/aws-trusted-owner-material-service.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { canonicalProviderCapture, type ProviderCapturePayload }
  from "../src/cloud/provider-material-attestation.js";

const captureOwner = vi.hoisted(() => vi.fn());
vi.mock("../src/browser/trusted-greenhouse-owner-capture.js", () => ({
  captureTrustedGreenhouseOwner: captureOwner,
}));

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leadId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const profileArtifactId = "00000000-0000-4000-8000-000000000005";
const receiptArtifactId = "00000000-0000-4000-8000-000000000006";
const job = { provider: "greenhouse" as const, employerId: "acme", requisitionId: "12345" };
const jobKey = officialJobKey(job);
const postingUrl = "https://job-boards.greenhouse.io/acme/jobs/12345";
const postUrl = "https://job-boards.greenhouse.io/acme/jobs/12345/apply";
const embedUrl = "https://job-boards.greenhouse.io/embed/job_app?for=acme&token=12345";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
const keys = new Map([["owner-1", publicPem]]);
const run = { candidateId, runId, subjectId: "job-seeker-1", profileArtifactId,
  leaseToken, consentVersion: 1, leadId, receiptArtifactId, job, postUrl };
const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(200, 42)]);
const pdfSha256 = createHash("sha256").update(pdf).digest("hex");

function fixture() {
  const now = Math.floor(Date.now() / 1000);
  const lead = { pk: `LEAD#${leadId}`, sk: "VERIFIED", status: "open", leadId,
    job, jobKey, canonicalUrl: postingUrl, expiresAt: now + 500,
    sourceKey: `SOURCE#${"a".repeat(64)}`, verifiedAt: new Date((now - 20) * 1000).toISOString(),
    verifiedAtEpoch: now - 20,
    provenance: { kind: "official-ats-api", provider: "greenhouse",
      sourceUrl: "https://boards-api.greenhouse.io/v1/boards/acme/jobs",
      title: "Software Engineer", company: "Acme", location: "Remote",
      descriptionText: "Build software", sourcePublishedAt: null } };
  const questions = [{ name: "resume", id: "resume", kind: "file" as const,
    inputType: "file", multiple: false, accept: "application/pdf", group: null,
    label: "Resume", question: "Resume", required: true, choices: [],
    fingerprint: "a".repeat(64) }];
  const snapshot = { jobKey, embedUrl, postUrl, hiddenNames: ["authenticity_token"],
    questions, formFingerprint: "" };
  snapshot.formFingerprint = greenhouseFormFingerprint(snapshot);
  const payload: ProviderCapturePayload = { version: 1, candidateId, runId, jobKey,
    leadId, leaseToken, consentVersion: 1, postUrl,
    formFingerprint: snapshot.formFingerprint, capturedAtEpoch: now - 5,
    expiresAtEpoch: now + 300, snapshot,
    hiddenValues: [{ name: "authenticity_token", value: "owner-captured" }],
    files: [{ name: "resume", filename: "resume.pdf", contentType: "application/pdf" }],
    attestedBy: "owner-1" };
  const signed = { payload, signatureBase64: sign(null,
    canonicalProviderCapture(payload), privateKey).toString("base64") };
  const events: string[] = [];
  const db = { send: vi.fn(async (command: GetCommand) => {
    expect(command).toBeInstanceOf(GetCommand);
    expect(command.input.ConsistentRead).toBe(true);
    expect(command.input.Key).toEqual({ pk: `LEAD#${leadId}`, sk: "VERIFIED" });
    events.push("lead");
    return { Item: lead };
  }) };
  const ledger = { loadPreIntentMaterialRun: vi.fn(async () => { events.push("run"); return run; }),
    reserveProviderAttempt: vi.fn(async () => { events.push("reserve"); }),
    commitProviderMaterials: vi.fn(async () => { events.push("commit"); }) };
  const vault = { read: vi.fn(async () => Buffer.from("unused")),
    putProviderInputs: vi.fn(async () => { events.push("inputs"); }),
    putVerifiedJobPdf: vi.fn(async () => { events.push("pdf"); }) };
  const capture = vi.fn(async () => { events.push("capture"); return signed; });
  const renderPdf = vi.fn(async () => { events.push("render"); return {
    candidateId, runId, jobKey, leadId, profileArtifactId,
    filename: "resume.pdf", sha256: pdfSha256, bytes: Buffer.from(pdf) }; });
  const config: AwsTrustedOwnerMaterialConfig = { expectedScope: { candidateId, runId, leaseToken },
    region: "us-east-1", ledgerTable: "openapply-staging-run-ledger",
    entitlementTable: "openapply-staging-entitlements", artifactBucket: "private-test",
    kmsKeyArn: "arn:aws:kms:us-east-1:123456789012:key/test", privateRoot: "/tmp/owner",
    tectonicBinary: "/tmp/tectonic", tectonicCache: "/tmp/cache", attestedBy: "owner-1",
    ownerPrivateKeyPem: privatePem, reviewerPublicKeys: keys, ownerPublicKeys: keys };
  const service = () => createAwsTrustedOwnerMaterialService(config, {
    db: db as never, vault: vault as never, ledger: ledger as never,
    capture, renderPdf });
  return { service, events, db, ledger, vault, capture, renderPdf, lead, config, signed };
}

describe("private trusted owner material composition", () => {
  it("binds exact lead and writes only after a durable attempt reservation", async () => {
    const f = fixture();
    const result = await f.service().issue(candidateId, runId);
    expect(result.jobKey).toBe(jobKey);
    expect(f.capture).toHaveBeenCalledWith(run, postingUrl);
    expect(f.renderPdf).toHaveBeenCalledWith(run);
    expect(f.events).toEqual(["run", "lead", "capture", "lead", "render",
      "reserve", "inputs", "pdf", "commit"]);
    expect(f.db.send).toHaveBeenCalledTimes(2);
  });

  it("rejects a changed official lead before any encrypted write", async () => {
    const f = fixture();
    f.capture.mockImplementation(async () => {
      f.lead.provenance.descriptionText = "Changed while capturing";
      return { payload: {} as ProviderCapturePayload, signatureBase64: "" };
    });
    await expect(f.service().issue(candidateId, runId))
      .rejects.toThrow("Greenhouse lead changed during owner capture");
    expect(f.ledger.reserveProviderAttempt).not.toHaveBeenCalled();
    expect(f.vault.putProviderInputs).not.toHaveBeenCalled();
  });

  it("requires a dedicated owner key matching the pinned verifier key", () => {
    const f = fixture();
    const other = generateKeyPairSync("ed25519");
    f.config.ownerPrivateKeyPem = other.privateKey.export({ type: "pkcs8",
      format: "pem" }).toString();
    expect(() => f.service()).toThrow("Dedicated owner signing identity is unavailable");
  });

  it("uses the validated owner configuration even if caller mutates it later", async () => {
    const f = fixture();
    const service = f.service();
    f.config.ownerPrivateKeyPem = "replaced after validation";
    f.config.ledgerTable = "other-table";
    f.config.expectedScope.leaseToken = "00000000-0000-4000-8000-000000000099";
    const result = await service.issue(candidateId, runId);
    expect(result.jobKey).toBe(jobKey);
  });

  it("keeps default owner capture disabled without a trusted private endpoint", () => {
    const f = fixture();
    expect(() => createAwsTrustedOwnerMaterialService(f.config, {
      db: f.db as never, vault: f.vault as never, ledger: f.ledger as never,
      renderPdf: f.renderPdf,
    })).toThrow("Private Greenhouse owner read binding is unavailable");
    expect(captureOwner).not.toHaveBeenCalled();
  });

  it("passes only the current run and exact lead into the private owner read", async () => {
    const f = fixture();
    const privateRead = { privateBaseUrl:
      "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging",
      region: "us-east-1", endpointId: "vpce-a1b2c3" };
    f.config.privateRead = privateRead;
    captureOwner.mockResolvedValueOnce(f.signed);
    const service = createAwsTrustedOwnerMaterialService(f.config, {
      db: f.db as never, vault: f.vault as never, ledger: f.ledger as never,
      renderPdf: f.renderPdf,
    });
    privateRead.privateBaseUrl = "https://evil.example/staging";
    await service.issue(candidateId, runId);
    expect(captureOwner).toHaveBeenCalledWith(expect.objectContaining({
      run, postingUrl, privateRead: {
        config: { privateBaseUrl:
          "https://abcdefghij-vpce-a1b2c3.execute-api.us-east-1.amazonaws.com/staging",
          region: "us-east-1", endpointId: "vpce-a1b2c3" },
        scope: { candidateId, runId, leaseToken },
      },
    }));
    expect(f.events).toEqual(["run", "lead", "lead", "render",
      "reserve", "inputs", "pdf", "commit"]);
  });

  it("rejects a non-private or mismatched endpoint before issuing", () => {
    const f = fixture();
    f.config.privateRead = { privateBaseUrl: "https://evil.example/staging",
      region: "us-east-1", endpointId: "vpce-a1b2c3" };
    expect(() => f.service()).toThrow("Private Greenhouse read endpoint is unavailable");
  });

  it("rejects a stale task lease before capture or artifact writes", async () => {
    const f = fixture();
    f.ledger.loadPreIntentMaterialRun.mockResolvedValueOnce({ ...run,
      leaseToken: "00000000-0000-4000-8000-000000000099" });
    await expect(f.service().issue(candidateId, runId))
      .rejects.toThrow("Current exact-job run unavailable");
    expect(f.capture).not.toHaveBeenCalled();
    expect(f.ledger.reserveProviderAttempt).not.toHaveBeenCalled();
    expect(f.vault.putProviderInputs).not.toHaveBeenCalled();
  });

  it("rejects a different run before loading ledger state", async () => {
    const f = fixture();
    await expect(f.service().issue(candidateId,
      "00000000-0000-4000-8000-000000000099"))
      .rejects.toThrow("Owner material run scope changed");
    expect(f.ledger.loadPreIntentMaterialRun).not.toHaveBeenCalled();
  });
});

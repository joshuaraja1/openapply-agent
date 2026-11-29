import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalizeApprovedEmployerForm } from "../src/cloud/canonical-approved-form.js";
import { matchesApprovedEmployerForm } from "../src/cloud/approved-employer-form.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import type { TrustedPostBinding } from "../src/cloud/trusted-employer-post.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const postUrl = "https://boards.greenhouse.io/acme/jobs/123/apply";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123" };
const binding: TrustedPostBinding = { candidateId, runId, subjectId: "user-1", leaseToken, leadId, job,
  leadVerifiedAtEpoch: 1, reviewedLeadFingerprint: "a".repeat(64), consentVersion: 7,
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/reviewed:1",
  taskArn: "arn:aws:ecs:us-east-1:123456789012:task/browser-cluster/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  permitApprovedBy: "reviewer", permitReviewedPostingUrl: "https://boards.greenhouse.io/acme/jobs/123",
  permitApprovedAtEpoch: 1, formActionApprovedBy: "reviewer",
  formActionReviewedAtEpoch: 1, postUrl,
  receiptArtifactId: "00000000-0000-4000-8000-000000000005",
  approvedFormArtifactId: "00000000-0000-4000-8000-000000000007",
  approvedFormSha256: "b".repeat(64),
  entitlement: { pk: "SUBJECT#user-1", sk: "ENTITLEMENT#free-grant#fixture",
    record: { kind: "free-grant", subjectId: "user-1", grantId: "fixture",
      approvedBy: "staging", startsAt: "2020-01-01T00:00:00Z",
      endsAt: "2099-01-01T00:00:00Z", revokedAt: null } },
  entitlementRevision: "00000000-0000-4000-8000-000000000006" };
const manifest = { candidateId, runId, leaseToken, jobKey: officialJobKey(job), leadId,
  consentVersion: 7, postUrl, answers: [{ name: "first_name", value: "Taylor Smith" }],
  providerTokens: [{ name: "authenticity_token", value: "abc+123" }], files: [], cookie: "session=known" };

describe("canonical approved form serializer", () => {
  it("rebuilds URL encoded fields from approved values and keeps the trusted cookie", async () => {
    const request = { candidateId, runId, leaseToken, url: postUrl,
      contentType: "application/x-www-form-urlencoded", cookie: manifest.cookie,
      body: new TextEncoder().encode("authenticity_token=abc%2B123&first_name=Taylor+Smith") };
    const pending = canonicalizeApprovedEmployerForm(request, binding, manifest);
    request.body.fill(0);
    request.cookie = "session=changed";
    const result = await pending;
    expect(result).not.toBeNull();
    expect(result?.contentType).toBe("application/x-www-form-urlencoded");
    expect(result?.cookie).toBe("session=known");
    expect(new TextDecoder().decode(result?.body)).toBe(
      "authenticity_token=abc%2B123&first_name=Taylor+Smith");
    expect(await matchesApprovedEmployerForm({ ...request, cookie: result!.cookie!,
      contentType: result!.contentType, body: result!.body }, binding, manifest)).toBe(true);
    result?.body.fill(0);
  });

  it("rebuilds multipart files from the verified file bytes", async () => {
    const file = new TextEncoder().encode("%PDF-1.7\nsynthetic resume");
    const form = new FormData();
    form.append("first_name", "Taylor Smith");
    form.append("authenticity_token", "abc+123");
    form.append("resume", new Blob([file], { type: "application/pdf" }), "resume.pdf");
    const encoded = new Request(postUrl, { method: "POST", body: form });
    const request = { candidateId, runId, leaseToken, url: postUrl,
      contentType: encoded.headers.get("content-type")!, cookie: manifest.cookie,
      body: new Uint8Array(await encoded.arrayBuffer()) };
    const approved = { ...manifest, files: [{ name: "resume", filename: "resume.pdf",
      contentType: "application/pdf", sha256: createHash("sha256").update(file).digest("hex") }] };
    const result = await canonicalizeApprovedEmployerForm(request, binding, approved);
    expect(result?.contentType).toMatch(/^multipart\/form-data; boundary=/);
    const reparsed = await new Request(postUrl, { method: "POST",
      headers: { "content-type": result!.contentType },
      body: Uint8Array.from(result!.body).buffer }).formData();
    expect(reparsed.get("first_name")).toBe("Taylor Smith");
    const sentFile = reparsed.get("resume");
    expect(sentFile).toBeInstanceOf(File);
    expect(createHash("sha256").update(new Uint8Array(await (sentFile as File).arrayBuffer()))
      .digest("hex")).toBe(approved.files[0]!.sha256);
    expect(await matchesApprovedEmployerForm({ ...request,
      contentType: result!.contentType, body: result!.body }, binding, approved)).toBe(true);
    result?.body.fill(0);
  });

  it("rejects unknown, changed, and duplicate semantic fields", async () => {
    const base = { candidateId, runId, leaseToken, url: postUrl,
      contentType: "application/x-www-form-urlencoded", cookie: manifest.cookie };
    for (const body of ["first_name=Imposter&authenticity_token=abc%2B123",
      "first_name=Taylor+Smith&authenticity_token=abc%2B123&visa=yes",
      "first_name=Taylor+Smith&first_name=Taylor+Smith&authenticity_token=abc%2B123"]) {
      expect(await canonicalizeApprovedEmployerForm({ ...base,
        body: new TextEncoder().encode(body) }, binding, manifest)).toBeNull();
    }
  });
});

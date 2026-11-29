import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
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
const baseManifest = { candidateId, runId, leaseToken, jobKey: officialJobKey(job), leadId,
  consentVersion: 7, postUrl, answers: [{ name: "first_name", value: "Taylor" }],
  providerTokens: [{ name: "authenticity_token", value: "abc123" }], files: [] };

describe("approved employer form comparison", () => {
  it("accepts only exact reviewed answers and provider token", async () => {
    const request = { candidateId, runId, leaseToken, url: postUrl,
      contentType: "application/x-www-form-urlencoded",
      body: new TextEncoder().encode("first_name=Taylor&authenticity_token=abc123") };
    expect(await matchesApprovedEmployerForm(request, binding, baseManifest)).toBe(true);
    expect(await matchesApprovedEmployerForm({ ...request,
      body: new TextEncoder().encode("first_name=Taylor&authenticity_token=changed") },
    binding, baseManifest)).toBe(false);
    expect(await matchesApprovedEmployerForm({ ...request,
      body: new TextEncoder().encode("first_name=Taylor&authenticity_token=abc123&visa=yes") },
    binding, baseManifest)).toBe(false);
    expect(await matchesApprovedEmployerForm({ ...request,
      body: new TextEncoder().encode("first_name=Taylor&first_name=Taylor&authenticity_token=abc123") },
    binding, baseManifest)).toBe(false);
    expect(await matchesApprovedEmployerForm({ ...request,
      body: new TextEncoder().encode("first_name=%ZZ&authenticity_token=abc123") },
    binding, baseManifest)).toBe(false);
    expect(await matchesApprovedEmployerForm({ ...request, cookie: "browser-secret=1" },
    binding, baseManifest)).toBe(false);
    expect(await matchesApprovedEmployerForm(request, binding,
      { ...baseManifest, consentVersion: 6 })).toBe(false);
  });

  it("compares actual uploaded file bytes and metadata", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.7\nsynthetic test file");
    const form = new FormData();
    form.append("first_name", "Taylor");
    form.append("authenticity_token", "abc123");
    form.append("resume", new Blob([bytes], { type: "application/pdf" }), "resume.pdf");
    const outgoing = new Request(postUrl, { method: "POST", body: form });
    const request = { candidateId, runId, leaseToken, url: postUrl,
      contentType: outgoing.headers.get("content-type")!,
      body: new Uint8Array(await outgoing.arrayBuffer()) };
    const manifest = { ...baseManifest, files: [{ name: "resume", filename: "resume.pdf",
      contentType: "application/pdf", sha256: createHash("sha256").update(bytes).digest("hex") }] };
    expect(await matchesApprovedEmployerForm(request, binding, manifest)).toBe(true);
    expect(await matchesApprovedEmployerForm(request, binding,
      { ...manifest, files: [{ ...manifest.files[0]!, sha256: "0".repeat(64) }] })).toBe(false);
    expect(await matchesApprovedEmployerForm(request, binding,
      { ...manifest, files: [{ ...manifest.files[0]!, filename: "other.pdf" }] })).toBe(false);
  });
});

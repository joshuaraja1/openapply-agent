import { createHash } from "node:crypto";
import { GetCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { officialJobKey } from "../src/cloud/durable-journal.js";
import { DynamoTrustedApprovedFormReader }
  from "../src/cloud/trusted-approved-form-reader.js";
import { captureTrustedGreenhousePost, type TrustedEmployerPostPorts,
  type TrustedPostBinding } from "../src/cloud/trusted-employer-post.js";
import { sendGreenhousePostOnce } from "../src/cloud/trusted-greenhouse-transport.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const leaseToken = "00000000-0000-4000-8000-000000000003";
const leadId = "00000000-0000-4000-8000-000000000004";
const receiptArtifactId = "00000000-0000-4000-8000-000000000005";
const artifactId = "00000000-0000-4000-8000-000000000006";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const postUrl = "https://boards.greenhouse.io/acme/jobs/123456/apply";
const now = 1_800_000_000;
const binding = { candidateId, runId, leaseToken, leadId, receiptArtifactId,
  job, subjectId: "user-1", consentVersion: 1, postUrl,
  taskArn: "arn:aws:ecs:us-east-1:123456789012:task/browser-cluster/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  approvedFormArtifactId: artifactId,
  approvedFormSha256: createHash("sha256").update(JSON.stringify({ candidateId,
    runId, leaseToken, leadId, jobKey: officialJobKey(job), consentVersion: 1,
    postUrl, answers: [{ name: "first_name", value: "Taylor" }],
    providerTokens: [], files: [] })).digest("hex") } as TrustedPostBinding;
const capture = (request: Parameters<typeof captureTrustedGreenhousePost>[0],
  ports: TrustedEmployerPostPorts) => captureTrustedGreenhousePost(request, ports,
  binding.taskArn);
const manifest = { candidateId, runId, leaseToken, leadId,
  jobKey: officialJobKey(job), consentVersion: 1, postUrl,
  answers: [{ name: "first_name", value: "Taylor" }], providerTokens: [], files: [] };
const request = () => ({ candidateId, runId, leaseToken, url: postUrl,
  contentType: "application/x-www-form-urlencoded",
  body: new TextEncoder().encode("first_name=Taylor") });

function fixture() {
  const source = Buffer.from(JSON.stringify(manifest));
  const row = { pk: `CANDIDATE#${candidateId}`, sk: `APPROVED_FORM_MANIFEST#${runId}`,
    version: 1, artifactId, sha256: createHash("sha256").update(source).digest("hex"),
    candidateId, runId, subjectId: "user-1", jobKey: officialJobKey(job), leadId,
    receiptArtifactId, leaseToken, consentVersion: 1, postUrl };
  let available = true;
  const db = { send: vi.fn(async (command: unknown) => {
    expect(command).toBeInstanceOf(GetCommand);
    return { Item: available ? row : undefined };
  }) } as unknown as DynamoDBDocumentClient;
  const vault = { readApprovedFormVerified: vi.fn(async () => Buffer.from(source)) };
  const reader = new DynamoTrustedApprovedFormReader(db, "run-ledger",
    vault as never, () => now * 1000);
  let claimed = false;
  let receipt: Buffer | undefined;
  let attested: string | undefined;
  const fetchOnce = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe(postUrl);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    const response = new Response("Application received for requisition 123456", {
      status: 200, headers: { "content-type": "text/html" } });
    Object.defineProperty(response, "url", { value: postUrl });
    return response;
  });
  const ports: TrustedEmployerPostPorts = {
    loadAuthorizedBinding: vi.fn(async () => binding),
    loadApprovedFormManifest: value => reader.loadApprovedFormManifest(value),
    claimOneSend: vi.fn(async () => {
      if (claimed) return false;
      claimed = true;
      return true;
    }),
    sendOnce: (url, body, contentType, cookie) => sendGreenhousePostOnce(
      url, body, contentType, cookie, fetchOnce),
    // Synthetic response only. A real parser requires a consented exact-job fixture.
    parseExactConfirmation: vi.fn(async response =>
      new TextDecoder().decode(response.body).includes("requisition 123456")
        ? { job, confirmation: "Application received for requisition 123456" } : null),
    writeReceiptCreateOnly: vi.fn(async (_binding, plaintext) => {
      receipt = Buffer.from(plaintext);
    }),
    attestCreateOnly: vi.fn(async (_binding, digest) => { attested = digest; }),
    triggerVerifier: vi.fn(async () => {}),
  };
  return { ports, fetchOnce, source, row, vault, receipt: () => receipt,
    attested: () => attested, hideManifest: () => { available = false; } };
}

describe("synthetic trusted sender composition", () => {
  it("uses the encrypted exact-run manifest, one transport POST, and its own receipt bytes", async () => {
    const f = fixture();
    expect(await capture(request(), f.ports)).toBe("captured");
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(f.fetchOnce).toHaveBeenCalledTimes(1);
    expect(f.vault.readApprovedFormVerified).toHaveBeenCalledWith(candidateId, runId,
      artifactId, f.row.sha256);
    expect(f.attested()).toBe(createHash("sha256").update(f.receipt()!).digest("hex"));
    expect(JSON.parse(f.receipt()!.toString("utf8")).job).toEqual(job);
  });

  it("never claims or sends when the committed manifest is absent", async () => {
    const f = fixture();
    f.hideManifest();
    await expect(capture(request(), f.ports)).rejects.toThrow("approved form");
    expect(f.ports.claimOneSend).not.toHaveBeenCalled();
    expect(f.fetchOnce).not.toHaveBeenCalled();
  });

  it("does not retry an ambiguous send after response parsing fails", async () => {
    const f = fixture();
    f.ports.parseExactConfirmation = vi.fn(async () => { throw new Error("ambiguous receipt"); });
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(f.fetchOnce).toHaveBeenCalledTimes(1);
    expect(f.ports.attestCreateOnly).not.toHaveBeenCalled();
  });
});

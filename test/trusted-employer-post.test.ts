import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { captureTrustedGreenhousePost, type TrustedEmployerPostPorts }
  from "../src/cloud/trusted-employer-post.js";
import { officialJobKey } from "../src/cloud/durable-journal.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const artifactId = "00000000-0000-4000-8000-000000000003";
const leaseToken = "00000000-0000-4000-8000-000000000004";
const leadId = "00000000-0000-4000-8000-000000000005";
const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const url = "https://boards.greenhouse.io/acme/jobs/123456/apply";
const binding = { candidateId, runId, subjectId: "user-1", leaseToken, job, leadId,
  leadVerifiedAtEpoch: 1_800_000_000,
  reviewedLeadFingerprint: "a".repeat(64), consentVersion: 1,
  taskDefinitionArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/openapply-staging-greenhouse:7",
  taskArn: "arn:aws:ecs:us-east-1:123456789012:task/browser-cluster/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  permitApprovedBy: "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh",
  permitReviewedPostingUrl: "https://boards.greenhouse.io/acme/jobs/123456",
  permitApprovedAtEpoch: 1_799_999_940,
  formActionApprovedBy: "arn:aws:sts::123456789012:assumed-role/OpenApplyReviewer/josh",
  formActionReviewedAtEpoch: 1_800_000_000,
  postUrl: url, receiptArtifactId: artifactId,
  approvedFormArtifactId: "00000000-0000-4000-8000-000000000007",
  approvedFormSha256: "b".repeat(64),
  entitlement: { pk: "SUBJECT#user-1", sk: "ENTITLEMENT#free-grant#fixture",
    record: { kind: "free-grant" as const, subjectId: "user-1", grantId: "fixture",
      approvedBy: "staging", startsAt: "2020-01-01T00:00:00Z",
      endsAt: "2099-01-01T00:00:00Z", revokedAt: null } },
  entitlementRevision: "00000000-0000-4000-8000-000000000006" };
const capture = (request: Parameters<typeof captureTrustedGreenhousePost>[0],
  ports: TrustedEmployerPostPorts) => captureTrustedGreenhousePost(request, ports,
  binding.taskArn);
const request = () => ({ candidateId, runId, leaseToken, url, contentType: "application/x-www-form-urlencoded",
  body: new TextEncoder().encode("first_name=Taylor") });
const manifest = { candidateId, runId, leaseToken, jobKey: officialJobKey(job), leadId,
  consentVersion: 1, postUrl: url, answers: [{ name: "first_name", value: "Taylor" }],
  providerTokens: [], files: [] };

function fixture() {
  let claimed = false;
  let receipt: Uint8Array | undefined;
  let attested: string | undefined;
  const ports: TrustedEmployerPostPorts = {
    loadAuthorizedBinding: vi.fn(async () => binding),
    loadApprovedFormManifest: vi.fn(async () => manifest),
    claimOneSend: vi.fn(async () => {
      if (claimed) return false;
      claimed = true;
      return true;
    }),
    sendOnce: vi.fn(async () => ({ status: 200, url,
      body: new TextEncoder().encode("Application received for 123456") })),
    parseExactConfirmation: vi.fn(async () => ({ job,
      confirmation: "Application received for requisition 123456" })),
    writeReceiptCreateOnly: vi.fn(async (_binding, bytes) => { receipt = Uint8Array.from(bytes); }),
    attestCreateOnly: vi.fn(async (_binding, digest) => { attested = digest; }),
    triggerVerifier: vi.fn(async () => {}),
  };
  return { ports, receipt: () => receipt, attested: () => attested };
}

describe("trusted employer POST capture contract", () => {
  it("claims exactly one send and attests the encrypted receipt bytes it created", async () => {
    const f = fixture();
    expect(await capture(request(), f.ports)).toBe("captured");
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(f.ports.sendOnce).toHaveBeenCalledTimes(1);
    expect(f.ports.writeReceiptCreateOnly).toHaveBeenCalledTimes(1);
    expect(f.attested()).toBe(createHash("sha256").update(f.receipt()!).digest("hex"));
    expect(JSON.parse(new TextDecoder().decode(f.receipt())).job).toEqual(job);
    expect(f.ports.triggerVerifier).toHaveBeenCalledOnce();
    expect(f.ports.triggerVerifier).toHaveBeenCalledWith(candidateId, runId, leaseToken);
  });

  it.each([
    { name: "another job", patch: { url: "https://boards.greenhouse.io/acme/jobs/654321/apply" } },
    { name: "another host", patch: { url: "https://boards.greenhouse.io.evil.test/acme/jobs/123456/apply" } },
  ])("rejects $name before claiming or sending", async ({ patch }) => {
    const f = fixture();
    await expect(capture({ ...request(), ...patch }, f.ports)).rejects.toThrow();
    expect(f.ports.claimOneSend).not.toHaveBeenCalled();
    expect(f.ports.sendOnce).not.toHaveBeenCalled();
  });

  it("rejects a request whose lease differs from the trusted run binding", async () => {
    const f = fixture();
    await expect(capture({ ...request(),
      leaseToken: "00000000-0000-4000-8000-000000000099" }, f.ports))
      .rejects.toThrow("not bound");
    expect(f.ports.claimOneSend).not.toHaveBeenCalled();
  });

  it("rejects changed and extra applicant answers before making the permanent claim", async () => {
    const f = fixture();
    await expect(capture({ ...request(),
      body: new TextEncoder().encode("first_name=Invented") }, f.ports)).rejects.toThrow("form data");
    await expect(capture({ ...request(),
      body: new TextEncoder().encode("first_name=Taylor&visa=yes") }, f.ports)).rejects.toThrow("form data");
    await expect(capture({ ...request(),
      body: new TextEncoder().encode("first_name=Taylor&first_name=Taylor") }, f.ports))
      .rejects.toThrow("form data");
    await expect(capture({ ...request(), cookie: "secret=x" }, f.ports))
      .rejects.toThrow("form data");
    expect(f.ports.claimOneSend).not.toHaveBeenCalled();
    expect(f.ports.sendOnce).not.toHaveBeenCalled();
  });

  it("sends the exact approved snapshot when the browser mutates its request during claim", async () => {
    const f = fixture();
    const intercepted = request();
    const original = Uint8Array.from(intercepted.body);
    let sent: Uint8Array | undefined;
    f.ports.sendOnce = vi.fn(async (_destination, body) => {
      sent = Uint8Array.from(body);
      return { status: 200, url,
        body: new TextEncoder().encode("Application received for 123456") };
    });
    f.ports.claimOneSend = vi.fn(async () => {
      intercepted.body.fill(0);
      intercepted.url = "https://boards.greenhouse.io/acme/jobs/999/apply";
      intercepted.contentType = "application/x-www-form-urlencoded; changed=yes";
      return true;
    });
    expect(await capture(intercepted, f.ports)).toBe("captured");
    expect(f.ports.sendOnce).toHaveBeenCalledOnce();
    const [destination, transmitted, contentType] = vi.mocked(f.ports.sendOnce).mock.calls[0]!;
    expect(destination).toBe(url);
    expect(sent).toEqual(original);
    // The capture service zeroes its private buffer after sending.
    expect(Uint8Array.from(transmitted)).toEqual(new Uint8Array(original.length).fill(0));
    expect(contentType).toBe("application/x-www-form-urlencoded");
  });

  it("canonicalizes URL encoding instead of forwarding browser-owned bytes", async () => {
    const f = fixture();
    let sent: Uint8Array | undefined;
    f.ports.sendOnce = vi.fn(async (_destination, body) => {
      sent = Uint8Array.from(body);
      return { status: 200, url, body: new TextEncoder().encode("Application received for 123456") };
    });
    expect(await capture({ ...request(),
      body: new TextEncoder().encode("first_name=%54aylor") }, f.ports)).toBe("captured");
    expect(new TextDecoder().decode(sent)).toBe("first_name=Taylor");
  });

  it("rebuilds approved multipart fields and file bytes without browser headers", async () => {
    const f = fixture();
    const file = Buffer.from("%PDF-1.0\nreviewed resume\n", "utf8");
    const boundary = "browser-boundary";
    const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="first_name"\r\nX-Untrusted: injected\r\n\r\nTaylor\r\n--${boundary}\r\nContent-Disposition: form-data; name="resume"; filename="resume.pdf"\r\nContent-Type: application/pdf\r\nX-Untrusted: injected\r\n\r\n${file.toString("utf8")}\r\n--${boundary}--\r\n`);
    f.ports.loadApprovedFormManifest = vi.fn(async () => ({ ...manifest,
      files: [{ name: "resume", filename: "resume.pdf", contentType: "application/pdf",
        sha256: createHash("sha256").update(file).digest("hex") }] }));
    let sent: Buffer | undefined;
    let sentType: string | undefined;
    f.ports.sendOnce = vi.fn(async (_destination, bytes, contentType) => {
      sent = Buffer.from(bytes);
      sentType = contentType;
      return { status: 200, url, body: new TextEncoder().encode("Application received for 123456") };
    });
    expect(await capture({ ...request(), body,
      contentType: `multipart/form-data; boundary=${boundary}` }, f.ports)).toBe("captured");
    expect(sentType).toMatch(/^multipart\/form-data; boundary=openapply-[a-f0-9]{48}$/);
    expect(sent?.includes(Buffer.from("X-Untrusted"))).toBe(false);
    expect(sent?.includes(Buffer.from(boundary))).toBe(false);
    expect(sent?.includes(file)).toBe(true);
    const sentForm = await new Request("https://localhost.invalid/", { method: "POST",
      headers: { "content-type": sentType! }, body: Uint8Array.from(sent!).buffer }).formData();
    expect(sentForm.get("first_name")).toBe("Taylor");
    const sentFile = sentForm.get("resume");
    expect(sentFile).not.toBeNull();
    expect(typeof sentFile).not.toBe("string");
    if (sentFile && typeof sentFile !== "string") {
      expect(sentFile.name).toBe("resume.pdf");
      expect(Buffer.from(await sentFile.arrayBuffer())).toEqual(file);
    }
    const transmitted = vi.mocked(f.ports.sendOnce).mock.calls[0]![1];
    expect(Buffer.from(transmitted)).toEqual(Buffer.alloc(transmitted.byteLength));
  });

  it("rejects oversized form bytes and header injection before loading a run", async () => {
    const f = fixture();
    await expect(capture({ ...request(),
      body: new Uint8Array(2 * 1024 * 1024 + 1) }, f.ports)).rejects.toThrow();
    await expect(capture({ ...request(), cookie: "session=x\r\nInjected: yes" },
      f.ports)).rejects.toThrow();
    expect(f.ports.loadAuthorizedBinding).not.toHaveBeenCalled();
  });

  it("leaves a timed-out send claimed and never retries upstream", async () => {
    const f = fixture();
    f.ports.sendOnce = vi.fn(async () => { throw new Error("ambiguous timeout"); });
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(f.ports.sendOnce).toHaveBeenCalledOnce();
    expect(f.ports.attestCreateOnly).not.toHaveBeenCalled();
  });

  it.each([
    { name: "confirmed response", status: 200, parseThrows: false, outcome: "captured" },
    { name: "non-success response", status: 302, parseThrows: false, outcome: "needs_reconciliation" },
    { name: "parser failure", status: 200, parseThrows: true, outcome: "needs_reconciliation" },
  ])("erases $name bytes after the one-send decision", async ({ status, parseThrows, outcome }) => {
    const f = fixture();
    const responseBytes = Buffer.from("Employer response with applicant details", "utf8");
    f.ports.sendOnce = vi.fn(async () => ({ status, url, body: responseBytes }));
    if (parseThrows) f.ports.parseExactConfirmation = vi.fn(async () => {
      throw new Error("Parser could not establish exact job");
    });
    expect(await capture(request(), f.ports)).toBe(outcome);
    expect(responseBytes.equals(Buffer.alloc(responseBytes.byteLength))).toBe(true);
    expect(f.ports.sendOnce).toHaveBeenCalledOnce();
  });

  it("keeps a sent application in reconciliation when the verifier does not confirm", async () => {
    const f = fixture();
    f.ports.triggerVerifier = vi.fn(async () => {
      throw new Error("Trusted receipt verifier did not confirm the exact job");
    });
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(await capture(request(), f.ports)).toBe("needs_reconciliation");
    expect(f.ports.sendOnce).toHaveBeenCalledOnce();
    expect(f.ports.triggerVerifier).toHaveBeenCalledOnce();
    expect(f.ports.triggerVerifier).toHaveBeenCalledWith(candidateId, runId, leaseToken);
  });

  it("does not attest a redirect, wrong-job confirmation, or missing confirmation", async () => {
    const redirect = fixture();
    redirect.ports.sendOnce = vi.fn(async () => ({ status: 302, url,
      body: new Uint8Array() }));
    expect(await capture(request(), redirect.ports))
      .toBe("needs_reconciliation");
    expect(redirect.ports.attestCreateOnly).not.toHaveBeenCalled();

    const wrong = fixture();
    wrong.ports.parseExactConfirmation = vi.fn(async () => ({
      job: { ...job, requisitionId: "654321" }, confirmation: "Application received" }));
    expect(await capture(request(), wrong.ports))
      .toBe("needs_reconciliation");
    expect(wrong.ports.writeReceiptCreateOnly).not.toHaveBeenCalled();

    const missing = fixture();
    missing.ports.parseExactConfirmation = vi.fn(async () => null);
    expect(await capture(request(), missing.ports))
      .toBe("needs_reconciliation");
    expect(missing.ports.writeReceiptCreateOnly).not.toHaveBeenCalled();
  });
});

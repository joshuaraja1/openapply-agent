import { expect, it, vi } from "vitest";
import type { BrowserSnapshot } from "../src/browser/actions.js";
import type { HostedHandoffState } from "../src/cloud/hosted-handoff-state.js";
import { encodeHostedSiteSession } from "../src/cloud/hosted-site-session.js";
import { restoreAuthorizedHostedDraft } from "../src/cloud/restore-authorized-hosted-draft.js";

const candidateId = "00000000-0000-4000-8000-000000000001";
const runId = "00000000-0000-4000-8000-000000000002";
const artifactId = "00000000-0000-4000-8000-000000000003";
const siteHost = "jobs.example.test";
const formUrl = "https://jobs.example.test/apply/123";
const now = new Date("2026-11-30T12:00:00.000Z");
const job = { provider: "greenhouse", employerId: "example", requisitionId: "123" };
const binding = { candidateId, siteHost, artifactId, revision: 3 };
const draft: HostedHandoffState = { version: 1, candidateId, runId, job, formUrl,
  resumeSha256: "a".repeat(64), formManifestHash: "b".repeat(64),
  textEdits: [{ htmlName: "answer", value: "Fictional edit" }], capturedAt: now.toISOString(),
  blockerCodes: ["user-draft"], browserState: { cookies: [], origins: [] } };
const input = { session: binding, sourceRunId: runId, job, expectedFormUrl: formUrl,
  resumeSha256: draft.resumeSha256 };

function fixture() {
  const snapshot = (value: string): BrowserSnapshot => ({
    url: formUrl, title: "Application", formManifestHash: "b".repeat(64),
    controls: [{ ref: "answer-1", tag: "textarea", type: null, name: "Answer", role: null,
      value, required: false, options: [], reviewContext: { htmlName: "answer", formAction: null,
        formMethod: null, formTarget: null, submitAction: null, submitMethod: null, submitTarget: null,
        formEncoding: null, formNoValidate: null, submitEncoding: null, submitNoValidate: null,
        constraints: {}, optionValues: [] } }],
  });
  const browser = {
    openForm: vi.fn(async () => ({ authenticated: true, snapshot: snapshot("") })),
    fillText: vi.fn(async (_ref: string, value: string) => snapshot(value)),
    close: vi.fn(async () => {}),
  };
  const makeSession = (capturedAt = now.toISOString()) => encodeHostedSiteSession({
    version: 1, candidateId, siteHost, artifactId, capturedAt, expiresAt: "2026-11-30T13:00:00.000Z",
    browserState: draft.browserState,
  }, binding, now);
  const ports = {
    clock: () => now, loadDraft: vi.fn(async () => draft),
    assertPreSubmitRestoreAllowed: vi.fn(async () => {}),
    registry: { requireActive: vi.fn(async () => ({ ...binding,
      pk: "CANDIDATE#" + candidateId, sk: "SITE#" + siteHost, state: "active" as const,
      createdAtEpoch: Math.floor(now.getTime() / 1000),
      expiresAtEpoch: Math.floor(now.getTime() / 1000) + 3600,
    })) },
    vault: { readSiteSession: vi.fn(async () => makeSession()) },
    openFencedBrowser: vi.fn(async () => browser),
  };
  return { ports, browser, snapshot, makeSession };
}

it("restores the exact approved text and closes the private browser", async () => {
  const { ports, browser } = fixture();
  await expect(restoreAuthorizedHostedDraft(input, ports)).resolves.toBe("restored");
  expect(ports.openFencedBrowser).toHaveBeenCalledWith(draft.browserState);
  expect(browser.openForm).toHaveBeenCalledWith(formUrl);
  expect(browser.fillText).toHaveBeenCalledWith("answer-1", "Fictional edit");
  expect(browser.close).toHaveBeenCalledOnce();
});

it("restores the encrypted session draft only from a distinct replacement task", async () => {
  const { ports, browser } = fixture();
  const source = "arn:aws:ecs:us-east-1:123456789012:task/staging/original";
  const replacement = "arn:aws:ecs:us-east-1:123456789012:task/staging/replacement";
  const sourceHandoffId = "00000000-0000-4000-8000-000000000004";
  ports.vault.readSiteSession.mockImplementation(async () => encodeHostedSiteSession({
    version: 1, candidateId, artifactId, siteHost, capturedAt: now.toISOString(),
    expiresAt: "2026-11-30T13:00:00.000Z", browserState: draft.browserState,
    draft: { sourceTaskArn: source, sourceHandoffId, runId, job, formUrl, resumeSha256: draft.resumeSha256,
      formManifestHash: "b".repeat(64), textEdits: [{ htmlName: "answer", value: "Fictional edit" }] },
  }, binding, now));
  const requireStoppedReplacement = vi.fn(async () => {});
  await expect(restoreAuthorizedHostedDraft(input, ports))
    .rejects.toThrow("distinct replacement");
  expect(ports.openFencedBrowser).not.toHaveBeenCalled();
  const scope = { candidateId, siteHost, handoffId: "00000000-0000-4000-8000-000000000005",
    ownerTaskArn: replacement };
  await expect(restoreAuthorizedHostedDraft(input, { ...ports,
    replacement: { scope, tasks: { requireStoppedReplacement } } })).resolves.toBe("restored");
  expect(requireStoppedReplacement).toHaveBeenCalledWith({
    candidateId, siteHost, handoffId: sourceHandoffId, ownerTaskArn: source,
  }, scope);
  expect(ports.loadDraft).not.toHaveBeenCalled();
  expect(browser.fillText).toHaveBeenCalledWith("answer-1", "Fictional edit");
});

it("rejects a different posting or replaced session before opening a browser", async () => {
  const { ports, makeSession } = fixture();
  await expect(restoreAuthorizedHostedDraft({ ...input, expectedFormUrl: formUrl + "/different" }, ports))
    .rejects.toThrow("different application");
  ports.vault.readSiteSession.mockImplementation(async () => makeSession("2026-11-30T11:59:59.000Z"));
  await expect(restoreAuthorizedHostedDraft(input, ports)).rejects.toThrow("do not match");
  expect(ports.openFencedBrowser).not.toHaveBeenCalled();
});

it("waits for a new sign-in and never replays edits into a changed form", async () => {
  const { ports, browser, snapshot } = fixture();
  browser.openForm.mockResolvedValueOnce({ authenticated: false, snapshot: snapshot("") });
  await expect(restoreAuthorizedHostedDraft(input, ports)).resolves.toBe("reauthentication-required");
  browser.openForm.mockResolvedValueOnce({ authenticated: true,
    snapshot: { ...snapshot(""), formManifestHash: "c".repeat(64) } });
  await expect(restoreAuthorizedHostedDraft(input, ports)).rejects.toThrow("no longer matches");
  browser.openForm.mockImplementation(async () => {
    ports.assertPreSubmitRestoreAllowed.mockRejectedValueOnce(new Error("Final submit intent exists"));
    return { authenticated: true, snapshot: snapshot("") };
  });
  await expect(restoreAuthorizedHostedDraft(input, ports)).rejects.toThrow("Final submit intent exists");
  expect(browser.fillText).not.toHaveBeenCalled();
  expect(browser.close).toHaveBeenCalledTimes(3);
});

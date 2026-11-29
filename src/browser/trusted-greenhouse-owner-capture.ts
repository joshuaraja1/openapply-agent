import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { Frame, Page, Route } from "playwright";
import { z } from "zod";
import { officialSourceForLead } from "./verify-official.js";
import { assertServiceWorkersBlocked } from "./runtime.js";
import { snapshotGreenhouseQuestions } from "./greenhouse-question-snapshot.js";
import { isExactGreenhouseEmbed } from "./greenhouse-frame.js";
import { officialJobKey } from "../cloud/durable-journal.js";
import { exactClassicGreenhousePost } from "../cloud/reviewed-form-action.js";
import { assertProviderCaptureBinding, canonicalProviderCapture,
  providerCapturePayloadSchema, type SignedProviderCapture }
  from "../cloud/provider-material-attestation.js";
import type { FactBackedRun } from "../cloud/fact-backed-form-manifest.js";

const ownerId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const filename = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/);
const hiddenName = /^[A-Za-z][A-Za-z0-9_\[\].-]{0,127}$/;
export interface OwnerFetchedResponse {
  status: number; url: string; headers: Record<string, string>; body: Buffer;
}

async function fetchWithoutRedirect(route: Route): Promise<OwnerFetchedResponse> {
  const response = await route.fetch({ maxRedirects: 0, timeout: 15_000 });
  return { status: response.status(), url: response.url(),
    headers: response.headers(), body: await response.body() };
}

function exactEmbedUrl(raw: string, run: FactBackedRun): boolean {
  if (!isExactGreenhouseEmbed(raw, { boardToken: run.job.employerId,
    requisitionId: run.job.requisitionId })) return false;
  const url = new URL(raw);
  return [...url.searchParams.keys()].length === 2
    && [...url.searchParams.keys()].sort().join(",") === "for,token";
}

function exactEmbed(frame: Frame, run: FactBackedRun): boolean {
  return exactEmbedUrl(frame.url(), run);
}

async function hiddenValues(frame: Frame, postUrl: string): Promise<Array<{ name: string; value: string }>> {
  const raw = await frame.evaluate(() => {
    const forms = [...document.querySelectorAll("form")].filter(form =>
      form.querySelector("input:not([type=hidden]), select, textarea"));
    if (forms.length !== 1) throw new Error("Greenhouse owner form is ambiguous");
    const form = forms[0]!;
    if (form.querySelector("script") || [...form.querySelectorAll("*")].some(element =>
      [...element.attributes].some(attribute => /^on/i.test(attribute.name)))) {
      throw new Error("Executable markup inside employer form is unsupported");
    }
    const inputs = [...form.querySelectorAll('input[type="hidden"]')];
    if (inputs.length > 20) throw new Error("Too many hidden provider fields");
    return { documentUrl: document.URL, method: form.method.toLowerCase(),
      action: form.action,
      values: inputs.map(input => ({ name: (input as HTMLInputElement).name,
        value: (input as HTMLInputElement).value })).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      hasStorage: localStorage.length > 0 || sessionStorage.length > 0 };
  });
  if (raw.documentUrl !== frame.url() || raw.method !== "post" || raw.action !== postUrl
    || raw.hasStorage
    || raw.values.some(item => !hiddenName.test(item.name)
      || item.value.length < 1 || item.value.length > 4096
      || /[\u0000-\u001f\u007f<>]/.test(item.value))
    || new Set(raw.values.map(item => item.name)).size !== raw.values.length) {
    throw new Error("Greenhouse owner hidden values changed or are unsafe");
  }
  return raw.values;
}

async function noBrowserSession(page: Page): Promise<boolean> {
  const state = await page.context().storageState({ indexedDB: true });
  if (state.cookies.length || state.origins.length) return false;
  if (page.url() === "about:blank") return true;
  return page.evaluate(() => localStorage.length === 0 && sessionStorage.length === 0);
}

/** Private owner capture only. The caller must create a fresh, cookie-free
 * context with GET/HEAD-only routing before navigation. This function does
 * not navigate, submit, or issue a permit. It is not wired to Fargate. */
async function captureLoadedTrustedGreenhouseOwner(input: {
  page: Page; run: FactBackedRun; postingUrl: string;
  attestedBy: string; ownerPrivateKeyPem: string;
  pdfFilename?: string; nowEpoch?: number;
}): Promise<SignedProviderCapture> {
  const { page, run } = input;
  assertServiceWorkersBlocked(page.context());
  if (page.context().serviceWorkers().length || page.context().backgroundPages().length) {
    throw new Error("Fresh service-worker-free Greenhouse owner context required");
  }
  const now = input.nowEpoch ?? Math.floor(Date.now() / 1000);
  const official = officialSourceForLead(input.postingUrl);
  if (run.job.provider !== "greenhouse" || !official
    || official.source.provider !== "greenhouse"
    || official.source.boardToken.toLowerCase() !== run.job.employerId.toLowerCase()
    || official.postingId !== run.job.requisitionId
    || page.url() !== input.postingUrl
    || !exactClassicGreenhousePost(run.postUrl, run.job.employerId,
      run.job.requisitionId)) {
    throw new Error("Exact Greenhouse owner posting is unavailable");
  }
  if (!await noBrowserSession(page)) {
    throw new Error("Session-bearing Greenhouse owner capture is unsupported");
  }
  const frames = page.frames().filter(frame => exactEmbed(frame, run));
  if (frames.length !== 1 || page.frames().length !== 2) {
    throw new Error("Exact Greenhouse owner embed is unavailable");
  }
  const frame = frames[0]!;
  const embedUrl = frame.url();
  const first = await snapshotGreenhouseQuestions(frame, { job: run.job,
    embedUrl, postUrl: run.postUrl });
  const firstValues = await hiddenValues(frame, run.postUrl);
  const second = await snapshotGreenhouseQuestions(frame, { job: run.job,
    embedUrl, postUrl: run.postUrl });
  const secondValues = await hiddenValues(frame, run.postUrl);
  if (page.url() !== input.postingUrl || frame.url() !== embedUrl
    || !await noBrowserSession(page)
    || JSON.stringify(first) !== JSON.stringify(second)
    || JSON.stringify(firstValues) !== JSON.stringify(secondValues)
    || JSON.stringify(first.hiddenNames) !== JSON.stringify(firstValues.map(item => item.name))) {
    throw new Error("Greenhouse owner form changed during capture");
  }
  const fileControls = first.questions.filter(question => question.kind === "file");
  if (fileControls.length > 1 || fileControls.some(question => question.multiple)) {
    throw new Error("Greenhouse owner upload needs separate review");
  }
  if (fileControls.length && !filename.safeParse(input.pdfFilename).success) {
    throw new Error("Trusted job PDF filename is unavailable");
  }
  if (!ownerId.safeParse(input.attestedBy).success) {
    throw new Error("Trusted owner key ID is invalid");
  }
  const key: KeyObject = createPrivateKey(input.ownerPrivateKeyPem);
  if (key.asymmetricKeyType !== "ed25519" || key.type !== "private") {
    throw new Error("Ed25519 owner signing key required");
  }
  const payload = providerCapturePayloadSchema.parse({ version: 1,
    candidateId: run.candidateId, runId: run.runId,
    jobKey: officialJobKey(run.job), leadId: run.leadId,
    leaseToken: run.leaseToken, consentVersion: run.consentVersion,
    postUrl: run.postUrl, formFingerprint: first.formFingerprint,
    capturedAtEpoch: now, expiresAtEpoch: now + 600,
    snapshot: first, hiddenValues: firstValues,
    files: fileControls.map(question => ({ name: question.name,
      filename: input.pdfFilename!, contentType: "application/pdf" as const })),
    attestedBy: input.attestedBy });
  assertProviderCaptureBinding(payload, run, now);
  return { payload,
    signatureBase64: sign(null, canonicalProviderCapture(payload), key).toString("base64") };
}

/** Creates the read boundary before the first request and closes the page
 * after capture. Only the exact posting and exact matching embed can load;
 * writes, third-party resources, redirects, and WebSockets fail closed. */
export async function captureTrustedGreenhouseOwner(input: {
  page: Page; run: FactBackedRun; postingUrl: string;
  attestedBy: string; ownerPrivateKeyPem: string;
  pdfFilename?: string; nowEpoch?: number;
  /** Controlled fixture seam. Production must use the redirect-limited fetch. */
  fetchRequest?: (route: Route) => Promise<OwnerFetchedResponse>;
}): Promise<SignedProviderCapture> {
  const { page, run } = input;
  assertServiceWorkersBlocked(page.context());
  if (page.context().serviceWorkers().length || page.context().backgroundPages().length) {
    throw new Error("Fresh service-worker-free Greenhouse owner context required");
  }
  const official = officialSourceForLead(input.postingUrl);
  if (run.job.provider !== "greenhouse" || !official
    || official.source.provider !== "greenhouse"
    || official.source.boardToken.toLowerCase() !== run.job.employerId.toLowerCase()
    || official.postingId !== run.job.requisitionId
    || !exactClassicGreenhousePost(run.postUrl, run.job.employerId,
      run.job.requisitionId)) {
    throw new Error("Exact Greenhouse owner posting is unavailable");
  }
  if (page.url() !== "about:blank" || page.context().pages().length !== 1
    || !await noBrowserSession(page)) {
    throw new Error("Fresh private Greenhouse owner page required");
  }
  let blocked = 0;
  const routeRequest = async (route: Route) => {
    const request = route.request();
    const raw = request.url();
    const allowed = raw === input.postingUrl || exactEmbedUrl(raw, run);
    if (!allowed || !["GET", "HEAD"].includes(request.method().toUpperCase())) {
      blocked++;
      await route.abort("blockedbyclient");
      return;
    }
    const fetched = await (input.fetchRequest ?? fetchWithoutRedirect)(route);
    if (fetched.url !== raw || fetched.status < 200 || fetched.status >= 300
      || fetched.body.byteLength > 1_000_000
      || !/^text\/html(?:;|$)/i.test(fetched.headers["content-type"] ?? "")) {
      blocked++;
      await route.abort("blockedbyclient");
      return;
    }
    const headers = { ...fetched.headers };
    delete headers["content-length"];
    delete headers["content-encoding"];
    delete headers["transfer-encoding"];
    await route.fulfill({ status: fetched.status, headers, body: fetched.body });
  };
  await page.route("**/*", routeRequest);
  await page.routeWebSocket("**/*", socket => {
    blocked++;
    socket.close({ code: 1008, reason: "Owner capture network gate" });
  });
  try {
    await page.goto(input.postingUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
    const embed = page.frames().find(frame => exactEmbed(frame, run));
    if (embed) await embed.waitForLoadState("domcontentloaded", { timeout: 15_000 });
    if (blocked) throw new Error("Greenhouse owner page attempted unapproved network access");
    const signed = await captureLoadedTrustedGreenhouseOwner(input);
    if (blocked) throw new Error("Greenhouse owner page attempted unapproved network access");
    return signed;
  } finally {
    await page.close().catch(() => {});
  }
}

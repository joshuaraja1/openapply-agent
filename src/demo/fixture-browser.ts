/** A loopback-only employer fixture. No request in this module reaches a real ATS. */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

export interface FixtureApplication {
  id: string;
  jobId: string;
  applicant: { name: string; email: string };
  resumePath: string;
  checkpoint?: Record<string, unknown>;
}

export interface FixtureReceipt {
  receiptId: string;
  jobId: string;
  confirmationUrl: string;
}

export type FixturePreparation =
  | { kind: "waiting-human"; blocker: string; checkpoint: Record<string, unknown> }
  | { kind: "waiting-email"; checkpoint: Record<string, unknown> }
  | { kind: "ready"; checkpoint: Record<string, unknown> };

interface Draft { jobId: string; name: string; email: string; resumeName: string; resumeSha256: string }
interface Submission { attemptId: string; receipt: FixtureReceipt }

export interface FixtureAtsServer {
  baseUrl: string;
  close(): Promise<void>;
  submissions: ReadonlyMap<string, Submission>;
  submissionRequests: ReadonlyMap<string, number>;
  verifiedEmail: ReadonlySet<string>;
}

export interface FixtureVerificationMail {
  id: string; receivedAt: string; from: string; to: string[]; subject: string; bodyText: string;
}

function htmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function validId(value: string): boolean { return /^[a-zA-Z0-9_-]{1,80}$/.test(value); }

function pageShell(title: string, body: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${htmlEscape(title)}</title>
    <main><h1>${htmlEscape(title)}</h1>${body}</main></html>`;
}

function sendJson(res: import("node:http").ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readJson(req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > 2_000_000) throw new Error("request too large");
    chunks.push(part);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid JSON object");
  return parsed as Record<string, unknown>;
}

/** The challenge is a visible manual control, never solved by the agent adapter. */
export async function startFixtureAtsServer(options: {
  deliverVerification?: (message: FixtureVerificationMail) => Promise<void>;
  beforeReviewResponse?: (applicationId: string) => Promise<void>;
} = {}): Promise<FixtureAtsServer> {
  const drafts = new Map<string, Draft>();
  const solved = new Set<string>();
  const verifiedEmail = new Set<string>();
  const sentCodes = new Map<string, string>();
  const sentRequests = new Map<string, { applicationId: string; jobId: string }>();
  const submissions = new Map<string, Submission>();
  const submissionRequests = new Map<string, number>();
  let baseUrl = "";
  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
      const applicationId = url.searchParams.get("applicationId") ?? "";
      if (req.method === "GET" && url.pathname === "/health") return sendJson(res, 200, { ok: true, fixture: true });
      if (req.method === "GET" && url.pathname.startsWith("/apply/")) {
        const [, , jobId, stage = "start"] = url.pathname.split("/");
        if (!jobId || !validId(jobId) || !validId(applicationId)) return sendJson(res, 400, { error: "invalid fixture IDs" });
        const draft = drafts.get(applicationId);
        const title = `Fictional Works ${jobId} application`;
        let body: string;
        if (stage === "start") {
          body = `<p>Simulated employer form. No real application is sent.</p>
            <label>Full name<input id="full-name" required autocomplete="name" value="${htmlEscape(draft?.name ?? "")}"></label>
            <label>Email<input id="email" type="email" required autocomplete="email" value="${htmlEscape(draft?.email ?? "")}"></label>
            <label>Resume PDF<input id="resume" type="file" accept="application/pdf" required></label>
            <button id="continue" type="button">Continue</button><p id="error" role="alert"></p>
            <script>
              document.getElementById('continue').onclick = async () => {
                const file = document.getElementById('resume').files[0];
                const name = document.getElementById('full-name').value.trim();
                const email = document.getElementById('email').value.trim();
                if (!name || !email || !file) { document.getElementById('error').textContent = 'Complete required fields'; return; }
                const bytes = new Uint8Array(await file.arrayBuffer());
                let raw = ''; for (const byte of bytes) raw += String.fromCharCode(byte);
                const response = await fetch('/api/draft', { method:'POST', headers:{'content-type':'application/json'},
                  body:JSON.stringify({applicationId:'${applicationId}',jobId:'${jobId}',name,email,
                    resumeName:file.name,resumeBase64:btoa(raw)}) });
                if (!response.ok) { document.getElementById('error').textContent = 'Draft rejected'; return; }
                location.assign('/apply/${jobId}/review?applicationId=${applicationId}');
              };
            </script>`;
        } else if (stage === "review" && draft?.jobId === jobId) {
          await options.beforeReviewResponse?.(applicationId);
          const challenge = jobId.endsWith("-a") && !solved.has(applicationId);
          const emailChallenge = jobId.endsWith("-email") && !verifiedEmail.has(applicationId);
          body = `<p>Review simulated application for ${htmlEscape(draft.name)}.</p>
            <p>Resume uploaded: <strong id="resume-name">${htmlEscape(draft.resumeName)}</strong></p>
            ${challenge ? `<section id="challenge"><h2>Simulated CAPTCHA</h2>
              <p>Human action required. The agent must park this application.</p>
              <label>Fictional draft note <textarea id="draft-note"></textarea></label>
              <button id="solve" type="button">I completed the simulated challenge</button></section>` : ""}
            ${emailChallenge ? `<section id="email-challenge"><h2>Email verification required</h2>
              <label>Verification code<input id="verification-code" inputmode="numeric" autocomplete="one-time-code"></label>
              <button id="verify-email" type="button">Verify email</button></section>` : ""}
            <button id="submit" type="button" ${challenge || emailChallenge ? "disabled" : ""}>Submit simulated application</button>
            <p id="error" role="alert"></p><script>
              ${challenge ? `document.getElementById('solve').onclick = async () => {
                const response = await fetch('/api/challenge', {method:'POST',headers:{'content-type':'application/json'},
                  body:JSON.stringify({applicationId:'${applicationId}',jobId:'${jobId}'})});
                if(response.ok) location.reload();
              };` : ""}
              ${emailChallenge ? `document.getElementById('verify-email').onclick = async () => {
                const code = document.getElementById('verification-code').value.trim();
                const response = await fetch('/api/verify-code', {method:'POST',headers:{'content-type':'application/json'},
                  body:JSON.stringify({applicationId:'${applicationId}',jobId:'${jobId}',code})});
                if (!response.ok) {document.getElementById('error').textContent='Code rejected';return;}
                location.reload();
              };` : ""}
              document.getElementById('submit').onclick = async () => {
                const attemptId = document.getElementById('attempt-id').value;
                const response = await fetch('/api/submit', {method:'POST',headers:{'content-type':'application/json'},
                  body:JSON.stringify({applicationId:'${applicationId}',jobId:'${jobId}',attemptId,
                    resumeSha256:document.getElementById('expected-resume-sha256').value})});
                if (!response.ok) {document.getElementById('error').textContent='Submission rejected';return;}
                location.assign('/apply/${jobId}/confirmation?applicationId=${applicationId}');
              };
            </script><input id="attempt-id" type="hidden"><input id="expected-resume-sha256" type="hidden">`;
        } else if (stage === "confirmation" && submissions.get(applicationId)?.receipt.jobId === jobId) {
          const receipt = submissions.get(applicationId)!.receipt;
          body = `<p id="confirmation">Thank you for applying to Fictional Works for ${htmlEscape(jobId)}.</p>
            <p>Confirmation ID: <strong id="receipt-id">${htmlEscape(receipt.receiptId)}</strong></p>`;
        } else return sendJson(res, 404, { error: "fixture page unavailable" });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(pageShell(title, body));
      }
      if (req.method === "GET" && url.pathname === "/api/receipt") {
        if (!validId(applicationId)) return sendJson(res, 400, { error: "invalid application ID" });
        const receipt = submissions.get(applicationId)?.receipt;
        return sendJson(res, 200, { receipt: receipt && receipt.jobId === url.searchParams.get("jobId") ? receipt : null });
      }
      if (req.method === "POST" && ["/api/draft", "/api/challenge", "/api/request-code",
        "/api/verify-code", "/api/submit"].includes(url.pathname)) {
        const body = await readJson(req);
        const id = body.applicationId;
        const jobId = body.jobId;
        if (typeof id !== "string" || !validId(id) || typeof jobId !== "string" || !validId(jobId))
          return sendJson(res, 400, { error: "invalid fixture IDs" });
        if (url.pathname === "/api/draft") {
          if (submissions.has(id)) return sendJson(res, 409, { error: "already submitted" });
          const { name, email, resumeName, resumeBase64 } = body;
          if (typeof name !== "string" || !name.trim() || typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
            || typeof resumeName !== "string" || !resumeName.toLowerCase().endsWith(".pdf")
            || typeof resumeBase64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(resumeBase64))
            return sendJson(res, 400, { error: "invalid draft" });
          const bytes = Buffer.from(resumeBase64, "base64");
          if (bytes.length < 8 || bytes.length > 1_500_000 || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")))
            return sendJson(res, 400, { error: "invalid PDF" });
          drafts.set(id, { jobId, name: name.trim(), email, resumeName,
            resumeSha256: createHash("sha256").update(bytes).digest("hex") });
          return sendJson(res, 200, { saved: true });
        }
        if (drafts.get(id)?.jobId !== jobId) return sendJson(res, 409, { error: "draft job mismatch" });
        if (url.pathname === "/api/challenge") {
          if (!jobId.endsWith("-a")) return sendJson(res, 400, { error: "no challenge" });
          solved.add(id);
          return sendJson(res, 200, { solved: true });
        }
        if (url.pathname === "/api/request-code") {
          const requestId = body.requestId;
          if (!jobId.endsWith("-email") || !options.deliverVerification
            || typeof requestId !== "string" || !validId(requestId))
            return sendJson(res, 400, { error: "email fixture unavailable" });
          const previous = sentRequests.get(requestId);
          if (previous && (previous.applicationId !== id || previous.jobId !== jobId))
            return sendJson(res, 409, { error: "email request identity conflict" });
          if (!previous) {
            const code = String(100000 + (Number.parseInt(createHash("sha256")
              .update(`${id}:${jobId}:${requestId}`).digest("hex").slice(0, 8), 16) % 900000));
            const draft = drafts.get(id)!;
            await options.deliverVerification({ id: `fixture-mail-${requestId}`, receivedAt: new Date().toISOString(),
              from: "verify@fictional-works.example", to: [draft.email],
              subject: `Fictional Works verification req-${id}-${requestId}`,
              bodyText: `Your verification code is ${code}.` });
            sentCodes.set(id, code);
            sentRequests.set(requestId, { applicationId: id, jobId });
          }
          return sendJson(res, 200, { requested: true });
        }
        if (url.pathname === "/api/verify-code") {
          if (!jobId.endsWith("-email") || typeof body.code !== "string"
            || body.code !== sentCodes.get(id)) return sendJson(res, 403, { error: "invalid code" });
          verifiedEmail.add(id);
          return sendJson(res, 200, { verified: true });
        }
        submissionRequests.set(id, (submissionRequests.get(id) ?? 0) + 1);
        if (jobId.endsWith("-a") && !solved.has(id)) return sendJson(res, 409, { error: "challenge unresolved" });
        if (jobId.endsWith("-email") && !verifiedEmail.has(id))
          return sendJson(res, 409, { error: "email unverified" });
        if (typeof body.attemptId !== "string" || !validId(body.attemptId))
          return sendJson(res, 400, { error: "invalid attempt ID" });
        if (typeof body.resumeSha256 !== "string"
          || !/^[a-f0-9]{64}$/.test(body.resumeSha256)
          || body.resumeSha256 !== drafts.get(id)?.resumeSha256)
          return sendJson(res, 409, { error: "resume changed after review" });
        const existing = submissions.get(id);
        if (existing) {
          if (existing.attemptId !== body.attemptId || existing.receipt.jobId !== jobId)
            return sendJson(res, 409, { error: "already submitted" });
          return sendJson(res, 200, { receipt: existing.receipt });
        }
        const receipt: FixtureReceipt = { receiptId: `FIX-${createHash("sha256").update(`${id}:${jobId}`).digest("hex").slice(0, 12)}`,
          jobId, confirmationUrl: `${baseUrl}/apply/${jobId}/confirmation?applicationId=${id}` };
        submissions.set(id, { attemptId: body.attemptId, receipt });
        return sendJson(res, 200, { receipt });
      }
      sendJson(res, 404, { error: "not found" });
    } catch (error) { sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid request" }); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server did not bind TCP");
  baseUrl = `http://127.0.0.1:${address.port}`;
  return { baseUrl, submissions, submissionRequests, verifiedEmail,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

export class FixtureBrowserAdapter {
  private browser: Browser | undefined;
  private context: BrowserContext | undefined;
  private pages = new Map<string, Page>();
  private routeInstalled = false;

  private readonly ownsContext: boolean;

  constructor(readonly baseUrl: string, options: {
    context?: BrowserContext; page?: Page; applicationId?: string;
  } = {}) {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
      throw new Error("Fixture browser must connect only to a loopback fixture server");
    this.context = options.context;
    this.ownsContext = !options.context;
    if (options.page) {
      if (!options.context || !options.applicationId || options.page.context() !== options.context)
        throw new Error("Externally owned fixture page must match its context and application");
      this.pages.set(options.applicationId, options.page);
    }
  }

  private async page(application: FixtureApplication): Promise<Page> {
    if (!this.context) {
      this.browser = await chromium.launch({ headless: true });
      this.context = await this.browser.newContext({ serviceWorkers: "block" });
    }
    if (!this.routeInstalled) {
      await this.context.route("**/*", async route => {
        const target = new URL(route.request().url());
        if (target.origin !== this.baseUrl) return route.abort("blockedbyclient");
        return route.continue();
      });
      this.routeInstalled = true;
    }
    let page = this.pages.get(application.id);
    if (!page || page.isClosed()) { page = await this.context.newPage(); this.pages.set(application.id, page); }
    return page;
  }

  async prepare(application: FixtureApplication): Promise<FixturePreparation> {
    if (!validId(application.id) || !validId(application.jobId)) throw new Error("invalid fixture IDs");
    const page = await this.page(application);
    const url = `${this.baseUrl}/apply/${application.jobId}/start?applicationId=${application.id}`;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.getByLabel("Full name").fill(application.applicant.name);
    await page.getByLabel("Email").fill(application.applicant.email);
    const bytes = await readFile(application.resumePath);
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("Fixture resume must be a PDF");
    await page.getByLabel("Resume PDF").setInputFiles(application.resumePath);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.waitForURL(`${this.baseUrl}/apply/${application.jobId}/review?applicationId=${application.id}`);
    const shownName = await page.locator("#resume-name").textContent();
    if (shownName !== basename(application.resumePath)) throw new Error("Fixture PDF upload was not confirmed");
    const checkpoint = { url: page.url(), jobId: application.jobId, resumeName: shownName,
      resumeSha256: createHash("sha256").update(bytes).digest("hex") };
    if (await page.locator("#challenge").isVisible().catch(() => false))
      return { kind: "waiting-human", blocker: "Simulated CAPTCHA requires human action", checkpoint };
    if (await page.locator("#email-challenge").isVisible().catch(() => false))
      return { kind: "waiting-email", checkpoint };
    if (!await page.getByRole("button", { name: "Submit simulated application" }).isEnabled())
      throw new Error("Fixture submission control is unavailable");
    return { kind: "ready", checkpoint };
  }

  async requestVerification(application: FixtureApplication, requestId: string): Promise<void> {
    if (!validId(requestId)) throw new Error("Invalid fixture email request ID");
    const response = await fetch(`${this.baseUrl}/api/request-code`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ applicationId: application.id, jobId: application.jobId, requestId }) });
    if (!response.ok) throw new Error(`Fixture email request failed: ${response.status}`);
  }

  async completeVerification(application: FixtureApplication, code: string): Promise<void> {
    if (!/^\d{6}$/.test(code)) throw new Error("Invalid fixture verification code");
    const page = await this.page(application);
    await page.goto(`${this.baseUrl}/apply/${application.jobId}/review?applicationId=${application.id}`);
    if (await page.locator("#email-challenge").isVisible()) {
      await page.getByLabel("Verification code").fill(code);
      await page.getByRole("button", { name: "Verify email" }).click();
      await page.locator("#email-challenge").waitFor({ state: "detached" });
    }
    if (!await page.getByRole("button", { name: "Submit simulated application" }).isEnabled())
      throw new Error("Fixture email verification did not unlock submission");
  }

  /** For manual handoff tests only. The agent never invokes this in prepare or submit. */
  async manualChallengePage(application: FixtureApplication): Promise<Page> {
    const page = await this.page(application);
    await page.goto(`${this.baseUrl}/apply/${application.jobId}/review?applicationId=${application.id}`);
    return page;
  }

  async submit(application: FixtureApplication, attemptId: string,
    beforeFinalClick: () => void = () => {}): Promise<FixtureReceipt> {
    if (!validId(attemptId)) throw new Error("invalid fixture attempt ID");
    const bytes = await readFile(application.resumePath);
    const currentHash = createHash("sha256").update(bytes).digest("hex");
    const expectedHash = application.checkpoint?.resumeSha256 ?? currentHash;
    if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(expectedHash)
      || expectedHash !== currentHash)
      throw new Error("Fixture resume changed after preparation");
    const page = await this.page(application);
    await page.goto(`${this.baseUrl}/apply/${application.jobId}/review?applicationId=${application.id}`);
    if (await page.locator("#challenge").isVisible().catch(() => false))
      throw new Error("Simulated challenge unresolved");
    await page.locator("#attempt-id").evaluate((input, value) => { (input as HTMLInputElement).value = value; }, attemptId);
    await page.locator("#expected-resume-sha256").evaluate((input, value) => {
      (input as HTMLInputElement).value = value;
    }, expectedHash);
    beforeFinalClick();
    await page.getByRole("button", { name: "Submit simulated application" }).click({ timeout: 5000 });
    await page.waitForURL(`${this.baseUrl}/apply/${application.jobId}/confirmation?applicationId=${application.id}`);
    const visible = await page.locator("#confirmation").textContent();
    if (!visible?.includes(`Fictional Works for ${application.jobId}`))
      throw new Error("Fixture confirmation does not identify the exact job");
    const receipt = await this.findReceipt(application);
    if (!receipt || receipt.confirmationUrl !== page.url()) throw new Error("Fixture receipt mismatch");
    if (await page.locator("#receipt-id").textContent() !== receipt.receiptId)
      throw new Error("Fixture receipt ID mismatch");
    return receipt;
  }

  async findReceipt(application: FixtureApplication): Promise<FixtureReceipt | null> {
    const url = new URL("/api/receipt", this.baseUrl);
    url.searchParams.set("applicationId", application.id);
    url.searchParams.set("jobId", application.jobId);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Fixture receipt lookup failed: ${response.status}`);
    const parsed: unknown = await response.json();
    if (!parsed || typeof parsed !== "object" || !("receipt" in parsed)) throw new Error("Invalid fixture receipt response");
    const receipt = parsed.receipt;
    if (receipt === null) return null;
    if (!receipt || typeof receipt !== "object" || !("jobId" in receipt) || receipt.jobId !== application.jobId
      || !("receiptId" in receipt) || typeof receipt.receiptId !== "string"
      || !("confirmationUrl" in receipt) || typeof receipt.confirmationUrl !== "string")
      throw new Error("Fixture receipt does not match application");
    return receipt as FixtureReceipt;
  }

  async close(): Promise<void> {
    if (this.ownsContext) { await this.context?.close(); await this.browser?.close(); }
    this.pages.clear();
  }
}

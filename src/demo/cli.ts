import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { StoredFakeVerificationMailbox, VerificationService, type VerificationRequest }
  from "../auth/verification-service.js";
import { EncryptedApplicationStateStore } from "../storage/encrypted-state.js";
import { FixtureBrowserAdapter, startFixtureAtsServer } from "./fixture-browser.js";
import { fictionalProfile, renderFictionalResume } from "./fictional-profile.js";
import { LocalDemoWorkflow } from "./local-workflow.js";

const execFileAsync = promisify(execFile);

function equalSecret(received: string | undefined, expected: string): boolean {
  if (!received) return false;
  const a = Buffer.from(received); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function serveInteractiveDashboard(databasePath: string, resumeAPath: string,
  resumeBPath: string, fixtureUrl: string,
  worker: (command: string, ...args: string[]) => Promise<unknown>): Promise<void> {
  const password = randomBytes(18).toString("base64url");
  const csrf = randomBytes(18).toString("base64url");
  let busy = false;
  const server = createServer(async (req, res) => {
    const expected = `Basic ${Buffer.from(`demo:${password}`).toString("base64")}`;
    if (!equalSecret(req.headers.authorization, expected)) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="Fictional OpenApply demo"',
        "cache-control": "no-store" }); res.end("Authentication required"); return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && ["/resume-a.pdf", "/resume-b.pdf"].includes(url.pathname)) {
      const selectedPath = url.pathname === "/resume-a.pdf" ? resumeAPath : resumeBPath;
      const filename = url.pathname === "/resume-a.pdf" ? "avery-fixture-a.pdf" : "avery-fixture-b.pdf";
      res.writeHead(200, { "content-type": "application/pdf", "cache-control": "no-store",
        "content-disposition": `attachment; filename="${filename}"` });
      res.end(await readFile(selectedPath)); return;
    }
    if (req.method === "POST" && url.pathname === "/resume") {
      if (busy) { res.writeHead(409); res.end("Resume already running"); return; }
      busy = true;
      try {
        let body = "";
        for await (const chunk of req) {
          body += String(chunk);
          if (body.length > 1024) throw new Error("Request too large");
        }
        if (!equalSecret(new URLSearchParams(body).get("csrf") ?? undefined, csrf))
          throw new Error("Invalid request token");
        const workflow = new LocalDemoWorkflow(databasePath);
        const a = workflow.get("application-a");
        workflow.close();
        if (!a || a.stage !== "WAITING_HUMAN" || !a.interventionId)
          throw new Error("Application A has no active intervention");
        await worker("resume", a.id, a.interventionId);
        await worker("run-one");
        res.writeHead(303, { location: "/", "cache-control": "no-store" }); res.end();
      } catch (error) {
        res.writeHead(400, { "content-type": "text/plain", "cache-control": "no-store" });
        res.end(error instanceof Error ? error.message : "Resume failed");
      } finally { busy = false; }
      return;
    }
    if (req.method !== "GET" || url.pathname !== "/") { res.writeHead(404); res.end(); return; }
    const workflow = new LocalDemoWorkflow(databasePath);
    const a = workflow.get("application-a"); const b = workflow.get("application-b");
    workflow.close();
    const challengeUrl = `${fixtureUrl}/apply/fixture-a/review?applicationId=application-a`;
    const rows = [a, b].map(record => `<li><strong>${record?.id ?? "missing"}</strong>: ${record?.stage ?? "missing"}
      ${record?.receipt ? ` - fixture receipt ${record.receipt.receiptId}` : ""}</li>`).join("");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Fictional OpenApply demo</title>
      <main style="font:16px system-ui;max-width:680px;margin:3rem auto;line-height:1.6">
      <h1>Fictional OpenApply demo</h1><p>Simulated applications only. No employer was contacted.</p>
      <ul>${rows}</ul><p><a href="/resume-a.pdf">Download A's fictional résumé</a> ·
      <a href="/resume-b.pdf">Download B's fictional résumé</a></p>
      ${a?.stage === "WAITING_HUMAN" ? `<p>Application A needs a manual simulated challenge.
      <a href="${challengeUrl}" target="_blank" rel="noreferrer">Open the fixture challenge</a>, click its button,
      then return here and resume.</p><form action="/resume" method="post"><input type="hidden" name="csrf" value="${csrf}">
      <button>Resume application A</button></form>` : ""}
      <p>Refresh for current state. Press Ctrl-C in the terminal to stop.</p></main></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject); server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Dashboard did not bind loopback");
  process.stdout.write(`Fictional dashboard: http://127.0.0.1:${address.port}/\nUsername: demo\nPassword: ${password}\n`);
  await new Promise<void>(resolve => process.once("SIGINT", resolve));
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function demonstrateFakeMailbox(outputDirectory: string): Promise<void> {
  const key = randomBytes(32);
  const mailbox = new StoredFakeVerificationMailbox(new EncryptedApplicationStateStore(
    join(outputDirectory, "fictional-mailbox.enc.json"), key));
  const service = new VerificationService(mailbox, new EncryptedApplicationStateStore(
    join(outputDirectory, "fictional-verification.enc.json"), key));
  const start = Date.now();
  const requests: VerificationRequest[] = [
    { id: "email-a", tenantId: "fictional-user", applicationId: "application-a",
      accountEmail: "avery@example.invalid", company: "Northstar Labs", portalHost: "jobs.northstar.example",
      purpose: "email sign-in", requestedAt: new Date(start).toISOString(),
      expiresAt: new Date(start + 300_000).toISOString(),
      allowedSenderDomains: ["northstar.example"], correlationTag: "req-A" },
    { id: "email-b", tenantId: "fictional-user", applicationId: "application-b",
      accountEmail: "avery@example.invalid", company: "Cedar Systems", portalHost: "jobs.cedar.example",
      purpose: "email sign-in", requestedAt: new Date(start).toISOString(),
      expiresAt: new Date(start + 300_000).toISOString(),
      allowedSenderDomains: ["cedar.example"], correlationTag: "req-B" },
  ];
  for (const request of requests) await service.register(request);
  await mailbox.deliver({ id: "message-b", receivedAt: new Date(start + 1000).toISOString(),
    from: "verify@cedar.example", to: ["avery@example.invalid"],
    subject: "Cedar Systems verification req-B", bodyText: "Your verification code is 654321." });
  await mailbox.deliver({ id: "message-a", receivedAt: new Date(start + 1000).toISOString(),
    from: "verify@northstar.example", to: ["avery@example.invalid"],
    subject: "Northstar Labs verification req-A", bodyText: "Your verification code is 123456." });
  // No notification arrives. A new service instance reopens encrypted state and polls.
  const restarted = new VerificationService(new StoredFakeVerificationMailbox(
    new EncryptedApplicationStateStore(join(outputDirectory, "fictional-mailbox.enc.json"), key)),
    new EncryptedApplicationStateStore(join(outputDirectory, "fictional-verification.enc.json"), key));
  const matched = await restarted.reconcile(new Date(start + 2000).toISOString());
  if (matched.length !== 2
    || await restarted.consume("email-a", "fictional-user", "application-a") !== "123456"
    || await restarted.consume("email-b", "fictional-user", "application-b") !== "654321") {
    throw new Error("Fake mailbox correlation failed");
  }
  process.stdout.write("Two independent fictional email requests correlated after provider reopen.\n");
}

/** The compiled entry is used by the non-root cloud browser image; local development uses tsx. */
function workerCommand(databasePath: string, fixtureUrl: string, command: string,
  args: string[]): string[] {
  const compiled = fileURLToPath(new URL("./worker-cli.js", import.meta.url));
  if (existsSync(compiled)) return [compiled, databasePath, fixtureUrl, command, ...args];
  return ["--import", "tsx", "src/demo/worker-cli.ts", databasePath, fixtureUrl, command, ...args];
}

export async function runFictionalDemo(): Promise<void> {
  const outputParent = process.env.OPENAPPLY_DEMO_OUTPUT_DIR ?? tmpdir();
  await mkdir(outputParent, { recursive: true, mode: 0o700 });
  const outputDirectory = await mkdtemp(join(outputParent, "openapply-fictional-demo-"));
  const databasePath = join(outputDirectory, "workflow.sqlite");
  await writeFile(join(outputDirectory, "fictional-profile.json"),
    JSON.stringify(fictionalProfile, null, 2), { mode: 0o600 });
  const resumeAPath = join(outputDirectory, "avery-fixture-a.pdf");
  const resumeBPath = join(outputDirectory, "avery-fixture-b.pdf");
  const renderedA = await renderFictionalResume(fictionalProfile, "fixture-a", ["course-project"], resumeAPath);
  const renderedB = await renderFictionalResume(fictionalProfile, "fixture-b", ["web-form"], resumeBPath);
  const server = await startFixtureAtsServer();
  const applicationA = "application-a";
  const applicationB = "application-b";
  let humanBrowser: FixtureBrowserAdapter | undefined;
  try {
    const workflow = new LocalDemoWorkflow(databasePath);
    const applicant = { name: fictionalProfile.name, email: fictionalProfile.email };
    workflow.enqueue("fictional-user", { id: applicationA, jobId: "fixture-a", applicant, resumePath: resumeAPath });
    workflow.enqueue("fictional-user", { id: applicationB, jobId: "fixture-b", applicant, resumePath: resumeBPath });
    workflow.close();
    const worker = async (command: string, ...args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath,
        workerCommand(databasePath, server.baseUrl, command, args),
        { timeout: 45_000, cwd: process.cwd() });
      return JSON.parse(stdout) as Array<{ id: string; stage: string }>;
    };

    await worker("run-one");
    await worker("run-one");
    const parkedWorkflow = new LocalDemoWorkflow(databasePath);
    const parked = parkedWorkflow.get(applicationA);
    const completedB = parkedWorkflow.get(applicationB);
    parkedWorkflow.close();
    if (parked?.stage !== "WAITING_HUMAN" || completedB?.stage !== "SUBMITTED") {
      throw new Error("Fixture A did not park while B completed");
    }
    process.stdout.write("Fixture A parked for a simulated challenge; B submitted. Both workers exited.\n");
    await demonstrateFakeMailbox(outputDirectory);
    if (process.argv.includes("--interactive")) {
      process.stdout.write(`Fictional demo files: ${outputDirectory}\n`);
      await serveInteractiveDashboard(databasePath, resumeAPath, resumeBPath, server.baseUrl, worker);
      return;
    }

    // This is an explicit fake-human action on a loopback-only test page.
    humanBrowser = new FixtureBrowserAdapter(server.baseUrl);
    const pageForHuman = await humanBrowser.manualChallengePage(parked);
    await pageForHuman.getByRole("button", { name: "I completed the simulated challenge" }).click();
    await pageForHuman.locator("#challenge").waitFor({ state: "detached" });
    await humanBrowser.close(); humanBrowser = undefined;
    await worker("resume", applicationA, parked.interventionId!);
    await worker("run-one");

    const finalWorkflow = new LocalDemoWorkflow(databasePath);
    const a = finalWorkflow.get(applicationA);
    const b = finalWorkflow.get(applicationB);
    finalWorkflow.close();
    if (a?.stage !== "SUBMITTED" || b?.stage !== "SUBMITTED"
      || server.submissionRequests.get(applicationA) !== 1
      || server.submissionRequests.get(applicationB) !== 1) {
      throw new Error("Fixture did not produce one exact-job submission per application");
    }
    process.stdout.write(`${JSON.stringify({ mode: "fictional-local-fixture", outputDirectory,
      resumes: { applicationA: { path: resumeAPath, ...renderedA },
        applicationB: { path: resumeBPath, ...renderedB } },
      applicationA: { stage: a.stage, jobId: a.jobId, receipt: a.receipt },
      applicationB: { stage: b.stage, jobId: b.jobId, receipt: b.receipt },
      submitRequests: Object.fromEntries(server.submissionRequests) }, null, 2)}\n`);
  } finally {
    await humanBrowser?.close();
    await server.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runFictionalDemo().catch(error => { console.error(error); process.exitCode = 1; });
}

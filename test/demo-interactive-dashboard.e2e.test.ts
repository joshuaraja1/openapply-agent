import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";

describe.skipIf(process.env.OPENAPPLY_BROWSER_E2E !== "1")("fictional interactive dashboard", () => {
  it("requires authentication and resumes only after explicit fixture human action", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/demo/cli.ts", "--interactive"],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; let stderr = "";
    child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { output += String(chunk); });
    child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { stderr += String(chunk); });
    let directory: string | undefined;
    try {
      const deadline = Date.now() + 30_000;
      while (!output.includes("Password: ")) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Dashboard failed to start: ${stderr}`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const dashboardUrl = output.match(/Fictional dashboard: (http:\/\/127\.0\.0\.1:\d+\/)/)?.[1];
      const password = output.match(/Password: ([A-Za-z0-9_-]+)/)?.[1];
      directory = output.match(/Fictional demo files: ([^\n]+)/)?.[1];
      if (!dashboardUrl || !password || !directory) throw new Error("Dashboard startup output incomplete");
      expect((await fetch(dashboardUrl)).status).toBe(401);
      const auth = { authorization: `Basic ${Buffer.from(`demo:${password}`).toString("base64")}` };
      const first = await fetch(dashboardUrl, { headers: auth });
      expect(first.status).toBe(200);
      const html = await first.text();
      expect(html).toContain("application-a</strong>: WAITING_HUMAN");
      expect(html).toContain("application-b</strong>: SUBMITTED");
      const challengeUrl = html.match(/href="(http:\/\/127\.0\.0\.1:\d+\/apply\/fixture-a\/review\?applicationId=application-a)"/)?.[1];
      const csrf = html.match(/name="csrf" value="([A-Za-z0-9_-]+)"/)?.[1];
      if (!challengeUrl || !csrf) throw new Error("Handoff controls missing");
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        await page.goto(challengeUrl);
        await page.getByRole("button", { name: "I completed the simulated challenge" }).click();
        await page.locator("#challenge").waitFor({ state: "detached" });
      } finally { await browser.close(); }
      const resume = await fetch(new URL("/resume", dashboardUrl), { method: "POST", headers: {
        ...auth, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf }) });
      expect(resume.status).toBe(200);
      expect(await resume.text()).toContain("application-a</strong>: SUBMITTED");
    } finally {
      child.kill("SIGINT");
      await new Promise(resolve => child.once("exit", resolve));
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);
});

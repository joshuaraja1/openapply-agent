import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { armMyGreenhouseDraftNetwork, myGreenhouseDraftRequest, myGreenhouseSignInUrl }
  from "../src/browser/mygreenhouse-draft-network.js";
import { launchBrowser } from "../src/browser/runtime.js";
import { forwardTrustedMyGreenhouseDraft } from "../src/cloud/trusted-mygreenhouse-draft-transport.js";

const posting = "https://job-boards.greenhouse.io/greenhouse/jobs/8316689?gh_jid=8316689";
const verifyCode = "https://my.greenhouse.io/users/submit_code";

it("admits the first-party email sign-in request and denies employer writes in either phase", () => {
  const classify = (url: string, method: string, resourceType: string, phase: "sign-in" | "draft") =>
    myGreenhouseDraftRequest(posting, { url: () => url, method: () => method,
      resourceType: () => resourceType }, phase);
  expect(classify(myGreenhouseSignInUrl, "POST", "xhr", "sign-in")).toBe("sign-in");
  expect(classify(verifyCode, "POST", "xhr", "sign-in")).toBe("sign-in");
  expect(classify(verifyCode, "POST", "xhr", "draft")).toBeUndefined();
  expect(classify(verifyCode + "?next=/", "POST", "xhr", "sign-in")).toBeUndefined();
  expect(classify(myGreenhouseSignInUrl, "POST", "document", "draft")).toBeUndefined();
  expect(classify(myGreenhouseSignInUrl + "?redirect=https://example.test", "POST", "document", "sign-in"))
    .toBeUndefined();
  expect(classify("https://my.greenhouse.io/users/auth/google_oauth2", "POST", "document", "sign-in"))
    .toBeUndefined();
  for (const phase of ["sign-in", "draft"] as const) {
    expect(classify(posting, "POST", "document", phase)).toBeUndefined();
    expect(classify("https://job-boards.greenhouse.io/greenhouse/jobs/8316689/submit",
      "POST", "xhr", phase)).toBeUndefined();
    expect(classify("https://c.spl.greenhouse.io/tracker", "POST", "fetch", phase)).toBeUndefined();
  }
  expect(classify(posting, "GET", "document", "draft")).toBe("page");
  expect(classify(posting.replaceAll("8316689", "999"), "GET", "document", "draft")).toBeUndefined();
  expect(classify("https://job-boards.cdn.greenhouse.io/site.js", "GET", "script", "draft")).toBe("asset");
});

it("rechecks the real broker policy before sending an email code and never sends an employer write", async () => {
  const body = new TextEncoder().encode('{"email":"test@example.invalid","code":"000000"}');
  const input = { url: verifyCode, method: "POST", resourceType: "xhr",
    headers: new Headers({ "content-type": "application/json", "x-xsrf-token": "fixture",
      authorization: "Bearer fixture" }), body };
  const ports = { requireAuthorized: vi.fn(async () => ({ postingUrl: posting, phase: "sign-in" as const })),
    resolve: vi.fn(async () => "93.184.216.34"), send: vi.fn(async (_url, _ip, _method, _headers, _body) =>
      ({ status: 200, headers: {}, body: Buffer.from("response") })) };
  await expect(forwardTrustedMyGreenhouseDraft({ ...input, url: posting + "/apply" }, ports))
    .rejects.toThrow("outside its approved scope");
  expect(ports.resolve).not.toHaveBeenCalled();
  expect(ports.send).not.toHaveBeenCalled();
  await expect(forwardTrustedMyGreenhouseDraft(input, ports)).resolves.toMatchObject({ status: 200 });
  expect(ports.send.mock.calls[0]?.[0]).toEqual(new URL(verifyCode));
  expect(ports.send.mock.calls[0]?.[3]).toMatchObject({ origin: "https://my.greenhouse.io",
    "x-xsrf-token": "fixture" });
  expect(ports.send.mock.calls[0]?.[3]).not.toHaveProperty("authorization");
  expect(ports.send.mock.calls[0]?.[4]?.every((byte: number) => byte === 0)).toBe(true);
  await expect(forwardTrustedMyGreenhouseDraft(input, { ...ports, resolve: async () => "127.0.0.1" }))
    .rejects.toThrow("authorization changed");
  expect(ports.send).toHaveBeenCalledTimes(1);
});

it.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")(
  "never forwards an employer submission from the private Chromium form", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openapply-no-submit-"));
    const runtime = await launchBrowser({ profileDirectory: join(directory, "browser"),
      headless: true, serviceWorkers: "block" });
    try {
      const forward = vi.fn(async (route: import("playwright").Route) => {
        await route.fulfill({ contentType: "text/html", body: `<form method="post" action="${posting}">
          <button type="submit">Submit application</button></form>` });
      });
      await armMyGreenhouseDraftNetwork(runtime.context, { postingUrl: posting,
        phase: () => "draft", assertPrivateTransport: async () => {}, forward });
      const page = await runtime.context.newPage();
      await page.goto(posting);
      const denied = page.waitForEvent("requestfailed", { predicate: req => req.method() === "POST" });
      await page.getByRole("button", { name: "Submit application" }).click();
      expect((await denied).failure()?.errorText).toContain("BLOCKED");
      expect(forward).toHaveBeenCalledTimes(1);
    } finally {
      try { await runtime.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    }
  });

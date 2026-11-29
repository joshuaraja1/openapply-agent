import { describe, expect, it, vi } from "vitest";
import { parseGreenhouseFirstPartyConfirmation } from "../src/cloud/greenhouse-first-party-confirmation.js";
import { sendGreenhousePostOnce, type TrustedTransport }
  from "../src/cloud/trusted-greenhouse-transport.js";
import type { EmployerPostResponse } from "../src/cloud/trusted-employer-post.js";

const job = { provider: "greenhouse", employerId: "acme", requisitionId: "123456" };
const url = "https://job-boards.greenhouse.io/acme/jobs/123456/apply";
const success = "<!doctype html><html><body><main><h1>Application received for requisition 123456</h1></main></body></html>";

function response(html: string, overrides: Partial<EmployerPostResponse> = {}): EmployerPostResponse {
  return { status: 200, url, contentType: "text/html; charset=utf-8",
    body: new TextEncoder().encode(html), ...overrides };
}

describe("narrow first-party Greenhouse confirmation", () => {
  it("accepts only a typed exact-job response carried through the bounded transport", async () => {
    const postPinned = vi.fn<TrustedTransport["postPinned"]>(async destination => ({
      status: 200, url: destination.href, contentType: "text/html; charset=utf-8",
      body: new TextEncoder().encode(success),
    }));
    const transport: TrustedTransport = { resolve4: vi.fn(async () => ["8.8.8.8"]), postPinned };
    const sent = await sendGreenhousePostOnce(url,
      new TextEncoder().encode("first_name=Taylor"), "application/x-www-form-urlencoded",
      undefined, transport);
    expect(await parseGreenhouseFirstPartyConfirmation(sent, job)).toEqual({
      job, confirmation: "Application received for requisition 123456",
    });
    expect(postPinned).toHaveBeenCalledOnce();
    const untyped = { status: sent.status, url: sent.url, body: sent.body };
    expect(await parseGreenhouseFirstPartyConfirmation(untyped, job)).toBeNull();
  });

  it("accepts one explicit exact-job success heading from the first-party response", async () => {
    expect(await parseGreenhouseFirstPartyConfirmation(response(success), job)).toEqual({
      job, confirmation: "Application received for requisition 123456",
    });
  });

  it("keeps generic, wrong-job and multiple-heading pages uncertain", async () => {
    for (const html of [
      "<h1>Thank you for applying</h1>",
      "<h1>Application received for requisition 999999</h1>",
      "<h1>Application received for requisition 123456</h1><h2>Another heading</h2>",
      "<script>Application received for requisition 123456</script><h1>Thank you</h1>",
      "<script>document.querySelector('h1').hidden=true</script><h1>Application received for requisition 123456</h1>",
      "<div hidden><h1>Application received for requisition 123456</h1></div>",
      "<div aria-hidden=\"true\"><h1>Application received for requisition 123456</h1></div>",
      "<div style=\"display:none\"><h1>Application received for requisition 123456</h1></div>",
      "<h1>Application received for requisition 123456? No, please try again</h1>",
      "<h1>Application received for requisition 123456. Please try again</h1>",
      "<div class=\"hidden\"><h1>Application received for requisition 123456</h1></div>",
      "<style>.hidden{display:none}</style><h1>Application received for requisition 123456</h1>",
      "<link rel=\"stylesheet\" href=\"/styles.css\"><h1>Application received for requisition 123456</h1>",
      "<dialog><h1>Application received for requisition 123456</h1></dialog>",
      "<details><h1>Application received for requisition 123456</h1></details>",
      "<dialog open><h1>Application received for requisition 123456</h1></dialog>",
      "<div popover><h1>Application received for requisition 123456</h1></div>",
      "<audio><h1>Application received for requisition 123456</h1></audio>",
      "<video><h1>Application received for requisition 123456</h1></video>",
      "<canvas><h1>Application received for requisition 123456</h1></canvas>",
      "<select><option><h1>Application received for requisition 123456</h1></option></select>",
      "<main><h1>Application received for requisition 123456</h1><p>But your application was not submitted.</p></main>",
    ]) expect(await parseGreenhouseFirstPartyConfirmation(response(html), job)).toBeNull();
  });

  it("rejects a remaining form or visible validation error despite a success heading", async () => {
    for (const html of [
      `${success}<form action=\"/acme/jobs/123456/apply\"></form>`,
      `${success}<p>Please correct your email.</p>`,
    ]) expect(await parseGreenhouseFirstPartyConfirmation(response(html), job)).toBeNull();
  });

  it("rejects redirects, other origins, altered paths, errors, and malformed bytes", async () => {
    const missingContentType = response(success);
    delete missingContentType.contentType;
    const bad = [
      response(success, { status: 302 }),
      response(success, { status: 500 }),
      response(success, { url: "https://example.com/acme/jobs/123456/apply" }),
      response(success, { url: "https://job-boards.greenhouse.io/acme/jobs/999999/apply" }),
      response(success, { url: `${url}?next=https://example.com` }),
      response(success, { contentType: "text/plain" }),
      missingContentType,
      response(success, { contentType: "application/xhtml+xml" }),
      response(success, { body: new Uint8Array([0xff]) }),
      response(success, { body: new Uint8Array(32 * 1024 + 1) }),
    ];
    for (const item of bad) expect(await parseGreenhouseFirstPartyConfirmation(item, job)).toBeNull();
  });
});

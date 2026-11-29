import { describe, expect, it, vi } from "vitest";
import { fetchPinnedGreenhousePostingOnce, pinnedReadOptions,
  type PinnedReadTransport } from "../src/cloud/trusted-greenhouse-read-transport.js";

const url = "https://job-boards.greenhouse.io/acme/jobs/123456";
const embedUrl = "https://job-boards.greenhouse.io/embed/job_app?for=acme&token=123456";
const init = { method: "GET", redirect: "manual", headers: { accept: "text/html" },
  signal: AbortSignal.timeout(15_000) } as RequestInit;

function fixture(): PinnedReadTransport {
  const response = new Response("<h1>Job</h1>", { status: 200,
    headers: { "content-type": "text/html" } });
  Object.defineProperty(response, "url", { value: url });
  return { resolve4: vi.fn(async () => ["8.8.8.8"]),
    getPinned: vi.fn(async () => response) };
}

describe("pinned Greenhouse read transport", () => {
  it("pins one public address, hostname TLS, and a single GET without cookies", async () => {
    const transport = fixture();
    const response = await fetchPinnedGreenhousePostingOnce(url, init, transport);
    expect(response.status).toBe(200);
    expect(transport.resolve4).toHaveBeenCalledWith("job-boards.greenhouse.io");
    expect(transport.getPinned).toHaveBeenCalledOnce();
    const [destination, address, method, signal] = vi.mocked(transport.getPinned).mock.calls[0]!;
    expect(destination.href).toBe(url);
    expect(address).toBe("8.8.8.8");
    expect(method).toBe("GET");
    expect(signal).toBe(init.signal);
    const options = pinnedReadOptions(destination, address, method, signal);
    expect(options).toMatchObject({ method: "GET", servername: "job-boards.greenhouse.io",
      rejectUnauthorized: true, family: 4, agent: false,
      headers: { accept: "text/html", "accept-encoding": "identity" } });
    expect(options.lookup).toBeTypeOf("function");
    if (!options.lookup) throw new Error("Missing pinned lookup");
    await expect(new Promise<string>((resolve, reject) => options.lookup!(destination.hostname,
      { family: 4 }, (error, value) => error ? reject(error) : resolve(value as string))))
      .resolves.toBe(address);
  });

  it("permits only the canonical same-job classic embed shape", async () => {
    const transport = fixture();
    await fetchPinnedGreenhousePostingOnce(embedUrl, init, transport);
    expect(vi.mocked(transport.getPinned).mock.calls[0]?.[0].href).toBe(embedUrl);
    for (const attempted of [
      `${embedUrl}&redirect=https://evil.example`,
      `${embedUrl}#fragment`,
      embedUrl.replace("token=123456", "token=bad"),
      embedUrl.replace("job-boards.greenhouse.io", "job-boards.greenhouse.io.evil.example"),
      embedUrl.replace("?for=acme&token=123456", "?token=123456&for=acme"),
    ]) {
      const denied = fixture();
      await expect(fetchPinnedGreenhousePostingOnce(attempted, init, denied)).rejects.toThrow();
      expect(denied.getPinned).not.toHaveBeenCalled();
    }
  });

  it("rejects POST, caller headers, alternate hosts, and mixed DNS before a request", async () => {
    const attempts: Array<{ url: string; init: RequestInit }> = [
      { url, init: { ...init, method: "POST" } },
      { url, init: { ...init, body: "" } },
      { url, init: { ...init, headers: { accept: "text/html", cookie: "session=x" } } },
      { url, init: { ...init, redirect: "follow" } },
      { url: "https://job-boards.greenhouse.io.evil.test/acme/jobs/123456", init },
      { url: `${url}/apply`, init },
    ];
    for (const attempted of attempts) {
      const transport = fixture();
      await expect(fetchPinnedGreenhousePostingOnce(attempted.url, attempted.init,
        transport)).rejects.toThrow();
      expect(transport.getPinned).not.toHaveBeenCalled();
    }
    const transport = fixture();
    transport.resolve4 = vi.fn(async () => ["8.8.8.8", "169.254.169.254"]);
    await expect(fetchPinnedGreenhousePostingOnce(url, init, transport))
      .rejects.toThrow("DNS answer");
    expect(transport.getPinned).not.toHaveBeenCalled();
  });

  it("rejects a DNS stall before opening a socket", async () => {
    const transport = fixture();
    transport.resolve4 = vi.fn(async () => new Promise<string[]>(() => {}));
    await expect(fetchPinnedGreenhousePostingOnce(url, init, transport))
      .rejects.toThrow("DNS deadline exceeded");
    expect(transport.getPinned).not.toHaveBeenCalled();
  }, 5_000);
});

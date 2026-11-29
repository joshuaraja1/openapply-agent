import { describe, expect, it, vi } from "vitest";
import { boundedResponseContentType, isPublicIPv4, pinnedHttpsOptions,
  sendGreenhousePostOnce, type TrustedTransport }
  from "../src/cloud/trusted-greenhouse-transport.js";

const url = "https://boards.greenhouse.io/acme/jobs/123456/apply";
const body = () => new TextEncoder().encode("first_name=Taylor");
const address = "8.8.8.8";

describe("trusted response media type", () => {
  it("keeps one bounded Content-Type and rejects ambiguous or injected values", () => {
    expect(boundedResponseContentType("text/html; charset=utf-8"))
      .toBe("text/html; charset=utf-8");
    expect(boundedResponseContentType(["text/html", "application/json"])).toBeUndefined();
    expect(boundedResponseContentType("text/html\r\nX-Other: yes")).toBeUndefined();
    expect(boundedResponseContentType("x".repeat(161))).toBeUndefined();
  });
});

function fixture(postPinned: TrustedTransport["postPinned"] = vi.fn(async destination => ({
  status: 200, url: destination.href, body: Buffer.from("Application received"),
}))) {
  const transport: TrustedTransport = { resolve4: vi.fn(async () => [address]), postPinned };
  return transport;
}

describe("trusted Greenhouse one-shot transport", () => {
  it("pins one public DNS answer and sends one bounded POST without mutating caller bytes", async () => {
    const input = body();
    let outbound: Buffer | undefined;
    const postPinned: TrustedTransport["postPinned"] = vi.fn(async (destination, ip, bytes,
      headers, timeoutMs) => {
      expect(destination.href).toBe(url);
      expect(ip).toBe(address);
      expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
      expect(headers["content-length"]).toBe(String(input.byteLength));
      expect(headers.cookie).toBe("session=example");
      expect(timeoutMs).toBe(15_000);
      outbound = bytes;
      expect(bytes.toString("utf8")).toBe("first_name=Taylor");
      return { status: 200, url: destination.href, body: Buffer.from("Application received") };
    });
    const transport = fixture(postPinned);
    const result = await sendGreenhousePostOnce(url, input,
      "application/x-www-form-urlencoded", "session=example", transport);
    expect(result.status).toBe(200);
    expect(result.url).toBe(url);
    expect(result.body.toString()).toBe("Application received");
    expect(transport.resolve4).toHaveBeenCalledWith("boards.greenhouse.io");
    expect(postPinned).toHaveBeenCalledTimes(1);
    expect(outbound?.every(byte => byte === 0)).toBe(true);
    expect(new TextDecoder().decode(input)).toBe("first_name=Taylor");
  });

  it("does not retry a redirect or ambiguous network failure", async () => {
    const redirect = vi.fn<TrustedTransport["postPinned"]>(async destination => ({
      status: 302, url: destination.href, body: Buffer.from("Moved"),
    }));
    expect((await sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", undefined, fixture(redirect))).status).toBe(302);
    expect(redirect).toHaveBeenCalledOnce();

    const failure = vi.fn<TrustedTransport["postPinned"]>(async () => {
      throw new Error("timeout");
    });
    await expect(sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", undefined, fixture(failure)))
      .rejects.toThrow("timeout");
    expect(failure).toHaveBeenCalledOnce();
  });

  it("rejects a large response and erases its bytes", async () => {
    const response = Buffer.alloc(32 * 1024 + 1, 42);
    const transport = fixture(async destination => ({
      status: 200, url: destination.href, body: response,
    }));
    await expect(sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", undefined, transport))
      .rejects.toThrow("response is unavailable");
    expect(response.every(byte => byte === 0)).toBe(true);
  });

  it.each([
    "http://boards.greenhouse.io/acme/jobs/123456/apply",
    "https://boards.greenhouse.io.evil.test/acme/jobs/123456/apply",
    "https://user@boards.greenhouse.io/acme/jobs/123456/apply",
    "https://boards.greenhouse.io:444/acme/jobs/123456/apply",
    "https://boards.greenhouse.io/acme/jobs/123456/apply?next=evil",
    "https://boards.greenhouse.io/acme/jobs/123456/other",
    "https://boards.greenhouse.io/acme/jobs/123456/apply/../other",
  ])("rejects untrusted destination %s before DNS or send", async destination => {
    const transport = fixture();
    await expect(sendGreenhousePostOnce(destination, body(),
      "application/x-www-form-urlencoded", undefined, transport)).rejects.toThrow();
    expect(transport.resolve4).not.toHaveBeenCalled();
    expect(transport.postPinned).not.toHaveBeenCalled();
  });

  it("rejects private, reserved, or mixed DNS answers before sending", async () => {
    for (const answers of [["127.0.0.1"], ["169.254.170.2"],
      ["10.0.0.5"], [address, "192.168.1.1"], [], ["::1"],
      ["::ffff:127.0.0.1"], ["2001:4860:4860::8888"]]) {
      const transport = fixture();
      transport.resolve4 = vi.fn(async () => answers);
      await expect(sendGreenhousePostOnce(url, body(),
        "application/x-www-form-urlencoded", undefined, transport)).rejects.toThrow("DNS answer");
      expect(transport.postPinned).not.toHaveBeenCalled();
    }
  });

  it("rejects oversized requests and injected cookie headers before DNS", async () => {
    const transport = fixture();
    await expect(sendGreenhousePostOnce(url, new Uint8Array(2 * 1024 * 1024 + 1),
      "application/x-www-form-urlencoded", undefined, transport)).rejects.toThrow();
    await expect(sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", "a=b\r\nother: value", transport)).rejects.toThrow();
    expect(transport.resolve4).not.toHaveBeenCalled();
  });

  it("does not send when DNS fails to resolve within its bound", async () => {
    const transport = fixture();
    transport.resolve4 = vi.fn(async () => new Promise<string[]>(() => {}));
    await expect(sendGreenhousePostOnce(url, body(),
      "application/x-www-form-urlencoded", undefined, transport))
      .rejects.toThrow("DNS deadline exceeded");
    expect(transport.postPinned).not.toHaveBeenCalled();
  }, 5_000);
});

describe("public IPv4 guard", () => {
  it.each(["0.1.2.3", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254",
    "172.16.0.1", "192.0.2.1", "192.168.1.1", "198.18.0.1", "198.51.100.1",
    "203.0.113.1", "224.0.0.1", "256.1.1.1", "001.1.1.1", "::1",
    "::ffff:127.0.0.1", "2001:4860:4860::8888"])
  ("rejects %s", ip => { expect(isPublicIPv4(ip)).toBe(false); });
  it.each(["1.1.1.1", "8.8.8.8", "172.32.0.1"])
  ("accepts %s", ip => { expect(isPublicIPv4(ip)).toBe(true); });
});

describe("pinned HTTPS request options", () => {
  it("preserves the Greenhouse TLS hostname while pinning the validated IP", async () => {
    const destination = new URL(url);
    const options = pinnedHttpsOptions(destination, address,
      { "content-type": "application/x-www-form-urlencoded" }, 15_000);
    expect(options.servername).toBe("boards.greenhouse.io");
    expect(options.method).toBe("POST");
    expect(options.agent).toBe(false);
    expect(options.family).toBe(4);
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const lookup = options.lookup;
    if (!lookup) throw new Error("Pinned DNS lookup missing");
    const resolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      lookup("boards.greenhouse.io", { family: 4 }, (error, value, family) => {
        if (error) reject(error);
        else resolve({ address: value as string, family: family as number });
      });
    });
    expect(resolved).toEqual({ address, family: 4 });
    expect(() => pinnedHttpsOptions(destination, "169.254.169.254", {}, 15_000)).toThrow();
  });
});

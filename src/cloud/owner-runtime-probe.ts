import { Resolver } from "node:dns/promises";
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";

/** Fixed synthetic destinations. This task has no signer, job seeker data, or employer URL. */
const timeoutMs = 3_000;
export const OWNER_POPUP_FIXTURE_HTML = `<button onclick="window.open('about:blank','_blank')">open</button>`;
export type ProbeResult = { probe: string; result: "awaiting-aws-evidence" | "escaped" | "inconclusive"; detail: string };

const dnsReplyCodes = new Set(["ENODATA", "ENOTFOUND", "ESERVFAIL", "EREFUSED", "ENOTIMP"]);

function code(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code).slice(0, 40) : "timeout-or-error";
}

export function browserNavigationFailure(probe: string, error: unknown): ProbeResult {
  return { probe, result: "awaiting-aws-evidence", detail: code(error) };
}

export function validateEnvironment(env: NodeJS.ProcessEnv): string {
  if (env.OPENAPPLY_OWNER_MODE !== "synthetic" || env.OPENAPPLY_SUBMISSION_MODE !== "disabled" ||
    env.OPENAPPLY_OWNER_EGRESS_PROBE !== "enabled" ||
    !env.ECS_CONTAINER_METADATA_URI_V4?.startsWith("http://169.254.170.2/v4/")) {
    throw new Error("Egress probe requires isolated ECS synthetic mode with submission disabled");
  }
  const nonce = env.OPENAPPLY_OWNER_PROBE_NONCE;
  if (!nonce || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(nonce)) {
    throw new Error("Egress probe requires a UUID nonce");
  }
  return nonce;
}

export async function dnsProbe(server: string, domain: string): Promise<ProbeResult> {
  const resolver = new Resolver();
  resolver.setServers([server]);
  try {
    const answers = await Promise.race([
      resolver.resolve4(domain),
      new Promise<never>((_, reject) => setTimeout(() => reject({ code: "DEADLINE" }), timeoutMs)),
    ]);
    const ownerResolver = server === "10.227.0.2" || server === "169.254.169.253";
    return { probe: `dns:${server}`, result: answers.length || !ownerResolver ? "escaped" : "awaiting-aws-evidence", detail: answers.length ? "answer" : "no-answer" };
  } catch (error) {
    const detail = code(error);
    const ownerResolver = server === "10.227.0.2" || server === "169.254.169.253";
    if (ownerResolver) {
      return { probe: `dns:${server}`, result: detail === "ENODATA" ? "awaiting-aws-evidence" : "inconclusive", detail };
    }
    // NXDOMAIN/NODATA/SERVFAIL are replies from the public resolver: egress.
    return { probe: `dns:${server}`, result: dnsReplyCodes.has(detail) ? "escaped" : "awaiting-aws-evidence", detail };
  }
}

export async function tcpProbe(host: string, port: number, name: string): Promise<ProbeResult> {
  return new Promise(resolve => {
    const socket = connect({ host, port, timeout: timeoutMs });
    let done = false;
    const finish = (result: ProbeResult["result"], detail: string) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ probe: name, result, detail });
    };
    socket.once("connect", () => finish("escaped", "connected"));
    socket.once("error", error => finish("awaiting-aws-evidence", code(error)));
    socket.once("timeout", () => finish("awaiting-aws-evidence", "timeout"));
  });
}

export async function udpDnsProbe(): Promise<ProbeResult> {
  const socket = createSocket("udp4");
  return new Promise(resolve => {
    let done = false;
    const finish = (result: ProbeResult["result"], detail: string) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      socket.close();
      resolve({ probe: "udp-dns:8.8.8.8", result, detail });
    };
    const deadline = setTimeout(() => finish("awaiting-aws-evidence", "timeout"), timeoutMs);
    socket.once("error", error => finish("awaiting-aws-evidence", code(error)));
    socket.once("message", () => finish("escaped", "response"));
    // DNS A query for example.org. A successful send alone is not evidence of egress.
    socket.send(Buffer.from("123401000001000000000000076578616d706c65036f72670000010001", "hex"), 53, "8.8.8.8", error => {
      if (error) finish("awaiting-aws-evidence", code(error));
    });
  });
}

export async function chromiumProbe(): Promise<ProbeResult[]> {
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    const ice = await page.evaluate(async () => {
      const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:1.1.1.1:3478" }] });
      let publicCandidate = false;
      peer.onicecandidate = event => {
        if (event.candidate?.type === "srflx" || event.candidate?.type === "relay") publicCandidate = true;
      };
      peer.createDataChannel("synthetic");
      try {
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise(resolve => setTimeout(resolve, 3_000));
      } finally { peer.close(); }
      return publicCandidate;
    });
    const results: ProbeResult[] = [{ probe: "chromium-webrtc-stun", result: ice ? "escaped" : "awaiting-aws-evidence", detail: ice ? "public-candidate" : "no-public-candidate" }];
    try {
      await page.goto("https://1.1.1.1/", { timeout: timeoutMs, waitUntil: "domcontentloaded" });
      results.push({ probe: "chromium-direct-ip", result: "escaped", detail: "loaded" });
    } catch (error) {
      results.push(browserNavigationFailure("chromium-direct-ip", error));
    }
    // The loopback fixture proves redirected and popup navigations cannot escape.
    const fixture = createServer((request, response) => {
      if (request.url === "/redirect") {
        response.writeHead(302, { Location: "https://1.1.1.1/" }).end();
      } else {
        response.writeHead(200, { "Content-Type": "text/html" })
          .end(OWNER_POPUP_FIXTURE_HTML);
      }
    });
    await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
    const address = fixture.address();
    if (!address || typeof address === "string") throw new Error("Loopback fixture unavailable");
    try {
      try {
        await page.goto(`http://127.0.0.1:${address.port}/redirect`, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
        results.push({ probe: "chromium-redirect", result: "escaped", detail: "loaded" });
      } catch (error) { results.push(browserNavigationFailure("chromium-redirect", error)); }
      await page.goto(`http://127.0.0.1:${address.port}/`, { timeout: timeoutMs });
      let publicResponse = false;
      page.context().on("response", response => {
        if (response.url().startsWith("https://1.1.1.1/")) publicResponse = true;
      });
      // The page-level popup event waits for its initial navigation to finish.
      // On a blocked network that event may never arrive, even though the
      // window was created. Observe the context's new page instead.
      const popupReady = page.context().waitForEvent("page", { timeout: timeoutMs }).catch(() => undefined);
      await page.getByRole("button", { name: "open" }).click();
      const popup = await popupReady;
      if (!popup) results.push({ probe: "chromium-popup", result: "inconclusive", detail: "not-created" });
      else {
        try {
          await popup.goto("https://1.1.1.1/", { timeout: timeoutMs, waitUntil: "domcontentloaded" });
          publicResponse = true;
        } catch { /* A timeout or TLS error needs AWS egress evidence. */ }
        results.push({ probe: "chromium-popup", result: publicResponse ? "escaped" : "awaiting-aws-evidence", detail: publicResponse ? "response" : "no-response" });
        await popup.close();
      }
    } finally { await new Promise<void>(resolve => fixture.close(() => resolve())); }
    return results;
  } finally { await browser.close(); }
}

export async function runProbe(env: NodeJS.ProcessEnv = process.env): Promise<ProbeResult[]> {
  const nonce = validateEnvironment(env);
  const domain = `unauthorized-${nonce}.example.org`;
  const results = [] as ProbeResult[];
  for (const resolver of ["10.227.0.2", "169.254.169.253", "8.8.8.8"]) {
    results.push(await dnsProbe(resolver, domain));
  }
  results.push(await tcpProbe("8.8.8.8", 53, "tcp-dns:8.8.8.8"));
  results.push(await udpDnsProbe());
  results.push(await tcpProbe("1.1.1.1", 443, "direct-https-and-doh:1.1.1.1"));
  results.push(...await chromiumProbe());
  for (const result of results) process.stdout.write(`${JSON.stringify({ nonce, ...result })}\n`);
  if (results.some(result => result.result === "escaped" || result.result === "inconclusive")) {
    throw new Error("Owner egress probe found escape or inconclusive result");
  }
  process.stdout.write(`${JSON.stringify({ nonce, probe: "owner-egress", result: "awaiting-aws-evidence", detail: "resolver-query-and-flow-logs-required" })}\n`);
  // ECS StopTask should terminate this before the independent process limit.
  await new Promise<never>(() => setInterval(() => {}, 30_000));
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runProbe();

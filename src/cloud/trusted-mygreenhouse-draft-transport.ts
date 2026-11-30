import { request } from "node:https";
import { myGreenhouseDraftRequest } from "./mygreenhouse-draft-policy.js";
import { isPublicIPv4, resolvePinnedGreenhouseIPv4 } from "./trusted-greenhouse-transport.js";

const maxRequestBytes = 8 * 1024;
const maxPageBytes = 512 * 1024;
const maxAssetBytes = 4 * 1024 * 1024;
const sessionHeaders = ["accept", "cookie", "x-csrf-token", "x-xsrf-token",
  "x-requested-with", "x-inertia", "x-inertia-version"] as const;

type DraftRequest = { url: string; method: string; resourceType: string;
  headers: Headers; body?: Uint8Array };
type DraftResponse = { status: number; headers: Record<string, string | string[]>; body: Buffer };
type DraftBinding = { postingUrl: string; phase: "sign-in" | "draft" };
type PinnedRequest = (url: URL, address: string, method: string, headers: Record<string, string>,
  body: Buffer | undefined, limit: number) => Promise<DraftResponse>;

async function sendPinned(url: URL, address: string, method: string, headers: Record<string, string>,
  body: Buffer | undefined, limit: number): Promise<DraftResponse> {
  return new Promise((resolve, reject) => {
    const outbound = request(url, { method, headers, family: 4, agent: false,
      servername: url.hostname, rejectUnauthorized: true, maxHeaderSize: 16 * 1024,
      signal: AbortSignal.timeout(10_000),
      lookup: (_hostname, _options, callback) => callback(null, address, 4),
    }, response => {
      void (async () => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 500 || (status >= 300 && status < 400)
          || response.headers["x-inertia-location"]) throw new Error("Unexpected Greenhouse response");
        const output: DraftResponse["headers"] = {};
        for (const name of ["content-type", "content-encoding", "x-inertia"] as const) {
          const value = response.headers[name];
          if (typeof value === "string" && value.length <= 160) output[name] = value;
        }
        if (url.hostname === "my.greenhouse.io" || url.hostname === "job-boards.greenhouse.io") {
          const cookies = response.headers["set-cookie"];
          if (cookies?.length) output["set-cookie"] = cookies;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        try {
          for await (const chunk of response as AsyncIterable<Buffer>) {
            length += chunk.byteLength;
            if (length > limit) {
              chunk.fill(0);
              throw new Error("Greenhouse draft response is oversized");
            }
            chunks.push(chunk);
          }
          return { status, headers: output, body: Buffer.concat(chunks, length) };
        } finally { chunks.forEach(chunk => chunk.fill(0)); }
      })().then(resolve, error => {
        response.destroy();
        reject(error);
      });
    });
    outbound.once("error", reject);
    outbound.end(body);
  });
}

/** Trusted broker only. The caller authorizes one registered Fargate task and
 * derives the posting and phase from its durable handoff. No retries or
 * redirects are performed, including after a sign-in response is ambiguous. */
export async function forwardTrustedMyGreenhouseDraft(input: DraftRequest, ports: {
  requireAuthorized(): Promise<DraftBinding>;
  resolve?(hostname: string): Promise<string>;
  send?: PinnedRequest;
}): Promise<DraftResponse> {
  const binding = { ...await ports.requireAuthorized() };
  const { url, method, resourceType } = input;
  const purpose = myGreenhouseDraftRequest(binding.postingUrl, {
    url: () => url, method: () => method, resourceType: () => resourceType,
  }, binding.phase);
  if (!purpose || (purpose !== "sign-in" && input.body !== undefined)) {
    throw new Error("Greenhouse draft request is outside its approved scope");
  }
  const headers: Record<string, string> = { "accept-encoding": "identity" };
  if (purpose !== "asset") {
    for (const name of sessionHeaders) {
      const value = input.headers.get(name);
      if (value && value.length > maxRequestBytes) throw new Error("Greenhouse draft request header is oversized");
      if (value) headers[name] = value;
    }
  }
  const destination = new URL(url);
  let body: Buffer | undefined;
  try {
    if (purpose === "sign-in") {
      const type = input.headers.get("content-type");
      if (!type || !/^application\/(?:json|x-www-form-urlencoded)(?:;\s*charset=utf-8)?$/i.test(type)
        || !input.body?.byteLength || input.body.byteLength > maxRequestBytes) {
        throw new Error("Greenhouse sign-in request body is unavailable");
      }
      body = Buffer.from(input.body);
      headers["content-type"] = type;
      headers["content-length"] = String(body.byteLength);
      headers.origin = destination.origin;
    }
    const address = await (ports.resolve ?? resolvePinnedGreenhouseIPv4)(destination.hostname);
    const current = await ports.requireAuthorized();
    if (!isPublicIPv4(address) || current.postingUrl !== binding.postingUrl || current.phase !== binding.phase) {
      throw new Error("Greenhouse draft authorization changed");
    }
    const response = await (ports.send ?? sendPinned)(destination, address, method, headers, body,
      purpose === "asset" ? maxAssetBytes : maxPageBytes);
    try {
      const latest = await ports.requireAuthorized();
      if (latest.postingUrl !== binding.postingUrl || latest.phase !== binding.phase) {
        throw new Error("Greenhouse draft authorization changed");
      }
      return response;
    } catch (error) { response.body.fill(0); throw error; }
  } finally { body?.fill(0); }
}

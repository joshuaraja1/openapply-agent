import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentity, Provider } from "@smithy/types";
import { z } from "zod";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const region = z.string().regex(/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/);
const privateHost = /^([a-z0-9]{10})-(vpce-[a-f0-9]+)\.execute-api\.([a-z]{2}(?:-gov)?-[a-z]+-\d)\.amazonaws\.com$/;
const MAX_HTML_BYTES = 512 * 1024;

export interface PrivateGreenhouseReadScope {
  candidateId: string;
  runId: string;
  leaseToken: string;
}

export interface PrivateGreenhouseReadConfig {
  /** Exact PrivateBaseUrl CloudFormation output, never a caller-selected URL. */
  privateBaseUrl: string;
  region: string;
  endpointId: string;
}

export interface PrivateGreenhouseReadPorts {
  credentials?: Provider<AwsCredentialIdentity>;
  fetcher?: typeof fetch;
}

export function validatePrivateGreenhouseReadConfig(config: PrivateGreenhouseReadConfig): void {
  const base = new URL(config.privateBaseUrl);
  const host = privateHost.exec(base.hostname);
  if (!host || !region.safeParse(config.region).success
    || host[2] !== config.endpointId || host[3] !== config.region
    || base.protocol !== "https:" || base.port || base.username || base.password
    || base.pathname !== "/staging" || base.search || base.hash) {
    throw new Error("Private Greenhouse read endpoint is unavailable");
  }
}

/** IAM-signs one exact private API request. This library belongs in a future
 * reviewed owner task, not the untrusted application browser task. The API
 * derives the employer URL and validates task/run/lease/permit independently. */
export async function readPrivateGreenhousePosting(config: PrivateGreenhouseReadConfig,
  scope: PrivateGreenhouseReadScope, method: "GET" | "HEAD" = "GET",
  ports: PrivateGreenhouseReadPorts = {},
  resource: "posting" | "embed" = "posting"): Promise<Buffer> {
  validatePrivateGreenhouseReadConfig(config);
  const base = new URL(config.privateBaseUrl);
  const candidateId = uuid.parse(scope.candidateId);
  const runId = uuid.parse(scope.runId);
  const leaseToken = uuid.parse(scope.leaseToken);
  if ((method !== "GET" && method !== "HEAD")
    || (resource !== "posting" && resource !== "embed")) {
    throw new Error("Private Greenhouse read method is unavailable");
  }
  const path = `/staging/greenhouse/${candidateId}/${runId}`;
  const query = { leaseToken, ...(resource === "embed" ? { resource: "embed" } : {}) };
  const signer = new SignatureV4({ service: "execute-api", region: config.region,
    credentials: ports.credentials ?? defaultProvider(), sha256: Sha256 });
  const signed = await signer.sign({ method, protocol: "https:", hostname: base.hostname,
    path, query, headers: { host: base.hostname,
      accept: "text/html", "accept-encoding": "identity" } });
  const target = new URL(path, base.origin);
  target.searchParams.set("leaseToken", leaseToken);
  if (resource === "embed") target.searchParams.set("resource", "embed");
  const response = await (ports.fetcher ?? fetch)(target, { method,
    headers: signed.headers, redirect: "manual", credentials: "omit",
    cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (response.status !== 200 || response.url !== target.href
    || response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
      !== "text/html"
    || ![null, "identity"].includes(response.headers.get("content-encoding"))) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Private Greenhouse read response was rejected");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_HTML_BYTES)) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Private Greenhouse read response was oversized");
  }
  if (method === "HEAD") {
    await response.body?.cancel().catch(() => {});
    return Buffer.alloc(0);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  try {
    if (!reader) throw new Error("Private Greenhouse read body is unavailable");
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_HTML_BYTES) throw new Error("Private Greenhouse read response was oversized");
      chunks.push(Buffer.from(part.value));
    }
  } finally { await reader?.cancel().catch(() => {}); }
  const body = Buffer.concat(chunks, total);
  new TextDecoder("utf-8", { fatal: true }).decode(body);
  return body;
}

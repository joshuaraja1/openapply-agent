import { Sha256 } from "@aws-crypto/sha256-js";
import { createHash } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import type { AwsCredentialIdentity, Provider } from "@smithy/types";
import { z } from "zod";
import type { InterceptedEmployerPost } from "./trusted-employer-post.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const privateHost = /^([a-z0-9]{10})-(vpce-[a-f0-9]+)\.execute-api\.([a-z]{2}(?:-gov)?-[a-z]+-\d)\.amazonaws\.com$/;
const MAX_FORM_BYTES = 2 * 1024 * 1024;

export interface PrivateGreenhousePostConfig {
  /** Exact PrivateBaseUrl CloudFormation output, never a browser-provided URL. */
  privateBaseUrl: string;
  region: string;
  endpointId: string;
}

export interface PrivateGreenhousePostPorts {
  credentials?: Provider<AwsCredentialIdentity>;
  fetcher?: typeof fetch;
}

/** One signed call to the private sender. A 202 is terminal ambiguity: the
 * caller must reconcile the durable intent, never retry this employer form. */
export async function sendInterceptedGreenhousePost(config: PrivateGreenhousePostConfig,
  request: InterceptedEmployerPost, ports: PrivateGreenhousePostPorts = {}):
  Promise<"captured" | "needs_reconciliation"> {
  const base = new URL(config.privateBaseUrl);
  const host = privateHost.exec(base.hostname);
  if (!host || host[2] !== config.endpointId || host[3] !== config.region
    || base.protocol !== "https:" || base.port || base.username || base.password
    || base.pathname !== "/staging" || base.search || base.hash) {
    throw new Error("Private Greenhouse sender endpoint is unavailable");
  }
  const candidateId = uuid.parse(request.candidateId);
  const runId = uuid.parse(request.runId);
  const leaseToken = uuid.parse(request.leaseToken);
  if (request.body.byteLength < 1 || request.body.byteLength > MAX_FORM_BYTES
    || request.contentType.length > 160 || (request.cookie?.length ?? 0) > 8 * 1024) {
    throw new Error("Intercepted Greenhouse form is unavailable");
  }
  const path = `/staging/greenhouse/${candidateId}/${runId}`;
  const target = new URL(path, base.origin);
  const body = JSON.stringify({ leaseToken, url: request.url,
    contentType: request.contentType, ...(request.cookie === undefined ? {} : { cookie: request.cookie }),
    bodyBase64: Buffer.from(request.body).toString("base64") });
  const bytes = Buffer.from(body, "utf8");
  try {
    const signer = new SignatureV4({ service: "execute-api", region: config.region,
      credentials: ports.credentials ?? defaultProvider(), sha256: Sha256 });
    const signed = await signer.sign({ method: "POST", protocol: "https:",
      hostname: base.hostname, path,
      headers: { host: base.hostname, "content-type": "application/json",
        "x-amz-content-sha256": createHash("sha256").update(bytes).digest("hex") }, body: bytes });
    // Once fetch starts, a timeout or rejected response cannot prove that the
    // private sender did not claim and send the employer POST. Never surface
    // such an outcome as an ordinary retryable browser failure.
    try {
      const response = await (ports.fetcher ?? fetch)(target, { method: "POST",
        headers: signed.headers, body: bytes, redirect: "manual", credentials: "omit",
        cache: "no-store", signal: AbortSignal.timeout(20_000) });
      await response.body?.cancel().catch(() => {});
      if (response.url !== target.href || (response.status !== 204 && response.status !== 202)) {
        return "needs_reconciliation";
      }
      return response.status === 204 ? "captured" : "needs_reconciliation";
    } catch { return "needs_reconciliation"; }
  } finally { bytes.fill(0); }
}

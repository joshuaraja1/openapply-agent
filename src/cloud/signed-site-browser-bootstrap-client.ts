import { z } from "zod";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import { validatePrivateGreenhouseReadConfig, type PrivateGreenhouseReadConfig }
  from "./signed-private-greenhouse-read-client.js";

export function createSignedSiteBrowserBootstrap(config: PrivateGreenhouseReadConfig) {
  validatePrivateGreenhouseReadConfig(config);
  const base = new URL(config.privateBaseUrl);
  const target = new URL("/staging/site-browser-bootstrap", base.origin);
  const signer = new SignatureV4({ service: "execute-api", region: config.region,
    credentials: defaultProvider(), sha256: Sha256 });
  return async (payload: Record<string, string>) => {
    const body = JSON.stringify(payload);
    const signed = await signer.sign({ method: "POST", protocol: "https:", hostname: base.hostname,
      path: target.pathname, headers: { host: base.hostname, "content-type": "application/json" }, body });
    const response = await fetch(target, { method: "POST", headers: signed.headers, body,
      redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(7000), cache: "no-store" });
    if (response.url === target.href && payload.kind === "restore"
      && response.status === 200 && response.headers.get("content-type") === "application/json") {
      const data = await response.text();
      if (Buffer.byteLength(data, "utf8") > 8192) throw new Error("Fixture draft is oversized");
      return z.strictObject({ value: z.string().max(1024) }).parse(JSON.parse(data)).value;
    }
    if (response.status !== 204 || response.url !== target.href) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Private site-browser bootstrap was rejected");
    }
  };
}

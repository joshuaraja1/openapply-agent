import { z } from "zod";
import { createHash } from "node:crypto";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import { validatePrivateGreenhouseReadConfig, type PrivateGreenhouseReadConfig }
  from "./signed-private-greenhouse-read-client.js";
import { decodeHostedHandoff, type HostedHandoffState } from "./hosted-handoff-state.js";
import { replayAuthorizedHostedDraft, type HostedDraftRestoreBinding } from "./restore-authorized-hosted-draft.js";

async function readPrivateBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error("Private draft body is unavailable");
  const reader = response.body.getReader();
  const buffer = Buffer.alloc(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return buffer.subarray(0, length);
      if (length + value.byteLength > limit) {
        value.fill(0);
        throw new Error("Private draft body is oversized");
      }
      buffer.set(value, length);
      value.fill(0);
      length += value.byteLength;
    }
  } catch (error) {
    buffer.fill(0);
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

export function createSignedSiteBrowserBootstrap(config: PrivateGreenhouseReadConfig) {
  validatePrivateGreenhouseReadConfig(config);
  const base = new URL(config.privateBaseUrl);
  const target = new URL("/staging/site-browser-bootstrap", base.origin);
  const signer = new SignatureV4({ service: "execute-api", region: config.region,
    credentials: defaultProvider(), sha256: Sha256 });
  async function request(payload: Record<string, string>) {
    const body = JSON.stringify(payload);
    const signed = await signer.sign({ method: "POST", protocol: "https:", hostname: base.hostname,
      path: target.pathname, headers: { host: base.hostname, "content-type": "application/json" }, body });
    const response = await fetch(target, { method: "POST", headers: signed.headers, body,
      redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(7000), cache: "no-store" });
    if (response.url !== target.href) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Private site-browser bootstrap was rejected");
    }
    return response;
  }
  const bootstrap = async (payload: Record<string, string>) => {
    const response = await request(payload);
    if (payload.kind === "restore"
      && response.status === 200 && response.headers.get("content-type") === "application/json") {
      const data = await readPrivateBody(response, 8192);
      try { return z.strictObject({ value: z.string().max(1024) }).parse(JSON.parse(data.toString("utf8"))).value; }
      finally { data.fill(0); }
    }
    if (response.status !== 204) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Private site-browser bootstrap was rejected");
    }
  };
  return Object.assign(bootstrap, {
    async restoreHostedDraft(handoffId: string, binding: HostedDraftRestoreBinding,
      openFencedBrowser: Parameters<typeof replayAuthorizedHostedDraft>[1]["openFencedBrowser"]) {
      const { candidateId, siteHost } = binding.session;
      const response = await request({ kind: "restore-hosted-draft", candidateId, handoffId });
      if (response.status !== 200 || response.headers.get("content-type") !== "application/json") {
        await response.body?.cancel().catch(() => {});
        throw new Error("Private hosted checkpoint is unavailable");
      }
      const bytes = await readPrivateBody(response, 512_000);
      let draft: HostedHandoffState;
      let checkpointSha256: string;
      try {
        checkpointSha256 = createHash("sha256").update(bytes).digest("hex");
        draft = decodeHostedHandoff(bytes, { candidateId, runId: binding.sourceRunId,
          job: binding.job, employerHost: siteHost });
      } finally { bytes.fill(0); }
      if (draft.formUrl !== binding.expectedFormUrl || draft.resumeSha256 !== binding.resumeSha256) {
        throw new Error("Private checkpoint is for a different application");
      }
      return replayAuthorizedHostedDraft(draft, {
        async assertActive() {
          await bootstrap({ kind: "assert-hosted-restore", candidateId, handoffId, checkpointSha256 });
        },
        openFencedBrowser,
      });
    },
  });
}

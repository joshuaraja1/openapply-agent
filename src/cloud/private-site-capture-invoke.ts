import { z } from "zod";
import { canonicalSiteHost } from "./hosted-site-session.js";
import { saveHostedSiteSession } from "../hosted/hosted-site-session-save.js";
import type { SiteCaptureProof } from "./site-capture-attestation.js";

// A direct, IAM-scoped Lambda Invoke event carries an opaque base64url string.
// The browser state is never a field of a public HTTP request or a parsed
// Lambda event. The receiver checks this bound before decoding or cloning it.
const MAX_CAPTURE_INVOKE_BYTES = 128 * 1024;
const MAX_CAPTURE_INVOKE_BASE64 = Math.ceil(MAX_CAPTURE_INVOKE_BYTES * 4 / 3);
const uuid = z.uuid().refine(value => value === value.toLowerCase());
const capturePayload = z.strictObject({
  candidateId: uuid,
  handoffId: uuid,
  siteHost: z.string().max(253),
  taskArn: z.string().max(256),
  capturedAt: z.string().max(32),
  signature: z.string().max(100),
  browserState: z.strictObject({ cookies: z.array(z.unknown()), origins: z.array(z.unknown()) }),
});

export interface PrivateSiteCaptureInvoke {
  candidateId: string;
  handoffId: string;
  siteHost: string;
  capture: SiteCaptureProof;
}

/** Parse only a shallow, bounded transport envelope from a private Lambda
 * invocation. The caller must have IAM permission to invoke the exact
 * receiver; the signed capture and bound intent remain the final authority. */
export function decodePrivateSiteCaptureInvoke(event: unknown): PrivateSiteCaptureInvoke {
  if (!event || typeof event !== "object" || Array.isArray(event)
    || Object.keys(event).length !== 1 || !Object.hasOwn(event, "payloadBase64")) {
    throw new Error("Private site capture envelope is invalid");
  }
  const encoded = (event as { payloadBase64?: unknown }).payloadBase64;
  if (typeof encoded !== "string" || encoded.length < 1
    || encoded.length > MAX_CAPTURE_INVOKE_BASE64
    || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error("Private site capture payload is invalid or oversized");
  }
  const raw = Buffer.from(encoded, "base64url");
  if (raw.byteLength > MAX_CAPTURE_INVOKE_BYTES
    || raw.toString("base64url") !== encoded) {
    raw.fill(0);
    throw new Error("Private site capture payload is invalid or oversized");
  }
  let parsed: z.infer<typeof capturePayload>;
  try {
    parsed = capturePayload.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  } finally { raw.fill(0); }
  // The save port snapshots state with structuredClone before verifying its
  // signature. Reject pathological nesting before that clone can run.
  const pending: Array<{ value: unknown; depth: number }> = [
    { value: parsed.browserState, depth: 0 } ];
  let nodes = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (++nodes > 10_000 || depth > 16) throw new Error("Private site capture state is oversized");
    if (Array.isArray(value)) {
      for (const member of value) pending.push({ value: member, depth: depth + 1 });
    } else if (value && typeof value === "object") {
      for (const member of Object.values(value)) pending.push({ value: member, depth: depth + 1 });
    }
  }
  const siteHost = canonicalSiteHost(parsed.siteHost);
  if (siteHost !== parsed.siteHost) throw new Error("Private site capture host is invalid");
  return { candidateId: parsed.candidateId, handoffId: parsed.handoffId, siteHost,
    capture: { taskArn: parsed.taskArn, capturedAt: parsed.capturedAt,
      signature: parsed.signature, browserState: parsed.browserState } };
}

export type PrivateSiteCaptureSavePorts = Omit<Parameters<typeof saveHostedSiteSession>[3], "capture">;

/** Disabled composition for the future private owner-task receiver. It has no
 * public route, and no caller-supplied task ID is trusted: the save operation
 * reads the exact intent and verifies the task's Ed25519 proof before upload. */
export async function savePrivateSiteCaptureInvoke(event: unknown,
  ports: PrivateSiteCaptureSavePorts, clock: () => Date = () => new Date()
): Promise<{ state: "saved"; expiresAt: string }> {
  const input = decodePrivateSiteCaptureInvoke(event);
  const result = await saveHostedSiteSession(input.candidateId, input.handoffId,
    input.siteHost, { ...ports,
      capture: async (candidateId, handoffId, siteHost, expectedTaskArn) => {
        if (candidateId !== input.candidateId || handoffId !== input.handoffId
          || siteHost !== input.siteHost || expectedTaskArn !== input.capture.taskArn) {
          throw new Error("Private site capture binding changed");
        }
        return input.capture;
      } }, clock);
  return { state: "saved", expiresAt: result.expiresAt };
}

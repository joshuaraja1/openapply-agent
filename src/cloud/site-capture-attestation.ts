import { createHash, createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { canonicalSiteHost } from "./hosted-site-session.js";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
const taskArn = z.string().regex(
  /^arn:aws[a-z-]*:ecs:[a-z0-9-]+:\d{12}:task\/[A-Za-z0-9_-]+\/[A-Za-z0-9-]+$/);
const proof = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const nonce = z.string().regex(/^[a-f0-9]{64}$/);
const MAX_CAPTURE_STATE_BYTES = 120 * 1024;

function boundedStateJson(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Site capture state is invalid");
  }
  let budget = MAX_CAPTURE_STATE_BYTES;
  let nodes = 0;
  const seen = new Set<object>();
  function visit(item: unknown, depth: number): void {
    if (++nodes > 10_000 || depth > 16) throw new Error("Site capture state is oversized");
    if (item === null || typeof item === "boolean") { budget -= 5; }
    else if (typeof item === "number" && Number.isFinite(item)) { budget -= 24; }
    else if (typeof item === "string") { budget -= Buffer.byteLength(item, "utf8") + 2; }
    else if (typeof item === "object") {
      if (seen.has(item)) throw new Error("Site capture state is invalid");
      seen.add(item);
      if (Array.isArray(item)) {
        budget -= item.length + 2;
        for (const member of item) visit(member, depth + 1);
      } else {
        if (Object.getPrototypeOf(item) !== Object.prototype) {
          throw new Error("Site capture state is invalid");
        }
        const entries = Object.entries(item);
        budget -= entries.length * 2 + 2;
        for (const [key, member] of entries) {
          budget -= Buffer.byteLength(key, "utf8") + 2;
          visit(member, depth + 1);
        }
      }
      seen.delete(item);
    } else throw new Error("Site capture state is invalid");
    if (budget < 0) throw new Error("Site capture state is oversized");
  }
  visit(value, 0);
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json, "utf8") > MAX_CAPTURE_STATE_BYTES) {
    throw new Error("Site capture state is oversized");
  }
  return json;
}

export interface SiteCaptureProof {
  taskArn: string;
  capturedAt: string;
  browserState: { cookies: unknown[]; origins: unknown[] };
  signature: string;
}

/** A distinct Ed25519 key is bound to each one-time handoff. The public key
 * is safe to retain in the intent; its private half belongs only in the
 * isolated owner task and must never be sent to the account/browser API. */
export function parseSiteCapturePublicKey(value: string): string {
  if (!/^[A-Za-z0-9_-]{59}$/.test(value)) throw new Error("Site capture key is invalid");
  try {
    const der = Buffer.from(value, "base64url");
    if (der.length !== 44 || der.toString("base64url") !== value) throw new Error();
    const key = createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519"
      || key.export({ format: "der", type: "spki" }).toString("base64url") !== value) {
      throw new Error();
    }
    return value;
  } catch { throw new Error("Site capture key is invalid"); }
}

export function parseSiteCaptureNonce(value: string): string { return nonce.parse(value); }

export function siteCaptureMessage(input: {
  candidateId: string; handoffId: string; siteHost: string; taskArn: string;
  capturedAt: string; browserState: { cookies: unknown[]; origins: unknown[] };
  nonce: string;
}): Buffer {
  const capturedAt = new Date(input.capturedAt);
  if (!Number.isFinite(capturedAt.getTime()) || capturedAt.toISOString() !== input.capturedAt) {
    throw new Error("Site capture time is invalid");
  }
  const digest = createHash("sha256")
    .update(boundedStateJson(input.browserState)).digest("hex");
  return Buffer.from(["openapply-site-capture-v1", uuid.parse(input.candidateId),
    uuid.parse(input.handoffId), canonicalSiteHost(input.siteHost),
    taskArn.parse(input.taskArn), input.capturedAt, digest,
    parseSiteCaptureNonce(input.nonce)].join("\n"), "utf8");
}

export function verifySiteCaptureProof(capture: SiteCaptureProof, binding: {
  candidateId: string; handoffId: string; siteHost: string; taskArn: string;
  publicKey: string; nonce: string;
}, now = new Date()): void {
  if (capture.taskArn !== binding.taskArn) throw new Error("Site capture task changed");
  const capturedEpoch = Date.parse(capture.capturedAt);
  if (!Number.isFinite(capturedEpoch) || capturedEpoch > now.getTime() + 30_000
    || capturedEpoch < now.getTime() - 60_000) throw new Error("Site capture is stale");
  const signature = proof.parse(capture.signature);
  const bytes = Buffer.from(signature, "base64url");
  if (bytes.length !== 64 || bytes.toString("base64url") !== signature) {
    throw new Error("Site capture signature is invalid");
  }
  const publicKey = createPublicKey({ key: Buffer.from(parseSiteCapturePublicKey(binding.publicKey),
    "base64url"), format: "der", type: "spki" });
  const message = siteCaptureMessage({ candidateId: binding.candidateId,
    handoffId: binding.handoffId, siteHost: binding.siteHost,
    taskArn: binding.taskArn, capturedAt: capture.capturedAt,
    browserState: capture.browserState, nonce: binding.nonce });
  if (!verify(null, message, publicKey, bytes)) throw new Error("Site capture proof is invalid");
}

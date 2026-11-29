import { createHash } from "node:crypto";
import { matchesApprovedEmployerForm,
  type ApprovedEmployerFormManifest } from "./approved-employer-form.js";
import type { InterceptedEmployerPost, TrustedPostBinding } from "./trusted-employer-post.js";

const MAX_FORM_BYTES = 2 * 1024 * 1024;

/** An owned copy of the outgoing bytes. The caller must erase `body` after use. */
export interface CanonicalApprovedForm {
  body: Uint8Array;
  contentType: string;
  cookie?: string;
}

/** Rebuild a validated form from trusted values and verified file bytes.
 * This is an unwired staging primitive, not an authorization or send path. */
export async function canonicalizeApprovedEmployerForm(request: InterceptedEmployerPost,
  binding: TrustedPostBinding,
  approved: ApprovedEmployerFormManifest): Promise<CanonicalApprovedForm | null> {
  if (request.body.byteLength < 1 || request.body.byteLength > MAX_FORM_BYTES) return null;
  const snapshot = Uint8Array.from(request.body);
  let manifest: ApprovedEmployerFormManifest;
  try { manifest = structuredClone(approved); } catch { snapshot.fill(0); return null; }
  const input: InterceptedEmployerPost = { ...request, body: snapshot,
    url: request.url, contentType: request.contentType,
    ...(request.cookie === undefined ? {} : { cookie: request.cookie }) };
  try {
    if (!await matchesApprovedEmployerForm(input, binding, manifest)) return null;
    const form = await new Request("https://localhost.invalid/", { method: "POST",
      headers: { "content-type": input.contentType }, body: Uint8Array.from(snapshot).buffer }).formData();
    const text = new Map([...manifest.answers, ...manifest.providerTokens]
      .map(field => [field.name, field.value] as const));
    const files = new Map(manifest.files.map(file => [file.name, file] as const));
    const urlEncoded = input.contentType.toLowerCase() === "application/x-www-form-urlencoded";
    if (urlEncoded && files.size > 0) return null;
    const output = urlEncoded ? new URLSearchParams() : new FormData();
    for (const [name, value] of form) {
      const expectedText = text.get(name);
      if (expectedText !== undefined) {
        if (typeof value !== "string") return null;
        output.append(name, expectedText);
        continue;
      }
      const expectedFile = files.get(name);
      if (!expectedFile || typeof value === "string" || urlEncoded) return null;
      const bytes = new Uint8Array(await value.arrayBuffer());
      try {
        if (createHash("sha256").update(bytes).digest("hex") !== expectedFile.sha256) return null;
        (output as FormData).append(name,
          new Blob([bytes], { type: expectedFile.contentType }), expectedFile.filename);
      } finally { bytes.fill(0); }
    }
    let body: Uint8Array;
    let contentType: string;
    if (urlEncoded) {
      body = new TextEncoder().encode(output.toString());
      contentType = "application/x-www-form-urlencoded";
    } else {
      const encoded = new Request("https://localhost.invalid/", { method: "POST",
        body: output as FormData });
      contentType = encoded.headers.get("content-type") ?? "";
      body = new Uint8Array(await encoded.arrayBuffer());
    }
    if (body.byteLength < 1 || body.byteLength > MAX_FORM_BYTES) {
      body.fill(0);
      return null;
    }
    return { body, contentType,
      ...(manifest.cookie === undefined ? {} : { cookie: manifest.cookie }) };
  } catch { return null; } finally { snapshot.fill(0); }
}

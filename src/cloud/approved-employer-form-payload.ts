import { createHash, randomBytes } from "node:crypto";
import { matchesApprovedEmployerForm, type ApprovedEmployerFormManifest }
  from "./approved-employer-form.js";
import type { InterceptedEmployerPost, TrustedPostBinding } from "./trusted-employer-post.js";

const MAX_FORM_BYTES = 2 * 1024 * 1024;

export interface CanonicalEmployerPayload {
  body: Buffer;
  contentType: string;
}

/** Rebuild the employer request from approved semantic fields. The browser's
 * multipart headers and boundary are never forwarded to the trusted sender.
 * The caller must zero the returned body after the one-send transport settles. */
export async function canonicalApprovedEmployerPayload(request: InterceptedEmployerPost,
  binding: TrustedPostBinding, manifest: ApprovedEmployerFormManifest): Promise<CanonicalEmployerPayload | null> {
  if (!await matchesApprovedEmployerForm(request, binding, manifest)) return null;
  let form: FormData;
  try {
    form = await new Request("https://localhost.invalid/", { method: "POST",
      headers: { "content-type": request.contentType },
      body: Uint8Array.from(request.body).buffer }).formData();
  } catch { return null; }

  const textFields = [...manifest.answers, ...manifest.providerTokens];
  if (request.contentType.toLowerCase() === "application/x-www-form-urlencoded") {
    if (manifest.files.length) return null;
    const encoded = new URLSearchParams();
    for (const field of textFields) encoded.append(field.name, field.value);
    const body = Buffer.from(encoded.toString(), "utf8");
    if (body.byteLength < 1 || body.byteLength > MAX_FORM_BYTES) {
      body.fill(0);
      return null;
    }
    return { body, contentType: "application/x-www-form-urlencoded" };
  }

  const values: { name: string; value: Buffer; file?: { filename: string; contentType: string } }[] = [];
  try {
    for (const field of textFields) {
      const value = form.get(field.name);
      if (typeof value !== "string" || value !== field.value) return null;
      values.push({ name: field.name, value: Buffer.from(field.value, "utf8") });
    }
    for (const field of manifest.files) {
      const value = form.get(field.name);
      if (typeof value === "string" || value === null || value.name !== field.filename
        || value.type !== field.contentType) return null;
      const bytes = Buffer.from(await value.arrayBuffer());
      values.push({ name: field.name, value: bytes,
        file: { filename: field.filename, contentType: field.contentType } });
      if (createHash("sha256").update(bytes).digest("hex") !== field.sha256) return null;
    }
    let boundary: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = `openapply-${randomBytes(24).toString("hex")}`;
      const delimiter = Buffer.from(candidate, "ascii");
      if (values.every(field => !field.value.includes(delimiter))) {
        boundary = candidate;
        break;
      }
    }
    if (!boundary) return null;
    const chunks: Buffer[] = [];
    for (const field of values) {
      const header = field.file
        ? `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"; filename="${field.file.filename}"\r\nContent-Type: ${field.file.contentType}\r\n\r\n`
        : `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n`;
      chunks.push(Buffer.from(header, "ascii"), field.value, Buffer.from("\r\n", "ascii"));
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`, "ascii"));
    const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    if (length < 1 || length > MAX_FORM_BYTES) return null;
    return { body: Buffer.concat(chunks, length),
      contentType: `multipart/form-data; boundary=${boundary}` };
  } finally {
    for (const field of values) field.value.fill(0);
  }
}

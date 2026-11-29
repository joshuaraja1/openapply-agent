import { createHash, timingSafeEqual } from "node:crypto";
import { officialJobKey } from "./durable-journal.js";
import type { InterceptedEmployerPost, TrustedPostBinding } from "./trusted-employer-post.js";

/** Supplied by trusted profile/reviewer storage, never by the browser task. */
export interface ApprovedEmployerFormManifest {
  candidateId: string;
  runId: string;
  leaseToken: string;
  jobKey: string;
  leadId: string;
  consentVersion: number;
  postUrl: string;
  /** All semantic answers must have exact approved values. */
  answers: readonly { name: string; value: string }[];
  /** Provider tokens are exact observed values, never approved user facts. */
  providerTokens: readonly { name: string; value: string }[];
  /** Uploaded bytes must be the already verified, job-specific artifact. */
  files: readonly { name: string; filename: string; contentType: string; sha256: string }[];
  /** A cookie is allowed only when a trusted owner provides the exact value. */
  cookie?: string;
}

const fieldName = /^[A-Za-z][A-Za-z0-9_\[\].-]{0,127}$/;
const safeFilename = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const mediaType = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/;
const hex64 = /^[a-f0-9]{64}$/;
type ExpectedField = { kind: "text" | "file"; value?: string;
  filename?: string; contentType?: string; sha256?: string };

function exactString(actual: string, expected: string): boolean {
  const left = createHash("sha256").update(actual).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right) && actual.length === expected.length;
}

/** Fail closed on unreviewed fields, duplicate names, changed values/files, or
 * browser-supplied cookies. This has no network or ledger write side effects. */
export async function matchesApprovedEmployerForm(request: InterceptedEmployerPost,
  binding: TrustedPostBinding, manifest: ApprovedEmployerFormManifest): Promise<boolean> {
  if (request.body.byteLength < 1 || request.body.byteLength > 2 * 1024 * 1024
    || request.contentType.length > 160
    || !/^(?:multipart\/form-data; boundary=[a-zA-Z0-9'()+_,.\/:=?-]{1,70}|application\/x-www-form-urlencoded)$/i
      .test(request.contentType)
    || (request.cookie && (Buffer.byteLength(request.cookie) > 8 * 1024
      || /[\r\n\0]/.test(request.cookie)))) return false;
  if (manifest.candidateId !== binding.candidateId || manifest.runId !== binding.runId
    || manifest.leaseToken !== binding.leaseToken || manifest.jobKey !== officialJobKey(binding.job)
    || manifest.leadId !== binding.leadId || manifest.consentVersion !== binding.consentVersion
    || manifest.postUrl !== binding.postUrl || manifest.postUrl !== request.url
    || !exactString(request.cookie ?? "", manifest.cookie ?? "")) return false;
  const expected = new Map<string, ExpectedField>();
  const add = (name: string, item: ExpectedField) => {
    if (!fieldName.test(name) || expected.has(name)) return false;
    expected.set(name, item);
    return true;
  };
  if (manifest.answers.length + manifest.providerTokens.length + manifest.files.length < 1
    || manifest.answers.length + manifest.providerTokens.length + manifest.files.length > 100) return false;
  for (const answer of manifest.answers) {
    if (answer.value.length > 16_384 || !add(answer.name, { kind: "text", value: answer.value })) return false;
  }
  for (const token of manifest.providerTokens) {
    if (token.value.length > 4_096 || !add(token.name, { kind: "text", value: token.value })) return false;
  }
  for (const file of manifest.files) {
    if (!hex64.test(file.sha256) || !safeFilename.test(file.filename)
      || !mediaType.test(file.contentType) || file.contentType.length > 160
      || !add(file.name, { kind: "file", filename: file.filename,
        contentType: file.contentType, sha256: file.sha256 })) return false;
  }
  let form: FormData;
  try {
    if (request.contentType.toLowerCase() === "application/x-www-form-urlencoded") {
      const body = new TextDecoder("utf-8", { fatal: true }).decode(request.body);
      if (/%(?![a-fA-F0-9]{2})/.test(body)) return false;
    }
    form = await new Request("https://localhost.invalid/", { method: "POST",
      headers: { "content-type": request.contentType }, body: Uint8Array.from(request.body).buffer }).formData();
  } catch { return false; }
  const seen = new Set<string>();
  for (const [name, value] of form) {
    const item = expected.get(name);
    if (!item || seen.has(name)) return false;
    seen.add(name);
    if (item.kind === "text") {
      if (typeof value !== "string" || !exactString(value, item.value!)) return false;
    } else {
      if (typeof value === "string" || value.name !== item.filename
        || value.type !== item.contentType || value.size > 2 * 1024 * 1024) return false;
      const bytes = new Uint8Array(await value.arrayBuffer());
      const digest = createHash("sha256").update(bytes).digest("hex");
      bytes.fill(0);
      if (digest !== item.sha256) return false;
    }
  }
  return seen.size === expected.size;
}

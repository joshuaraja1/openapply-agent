import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

const MAX_ZIP_BYTES = 16 * 1024 * 1024;

/** Read the exact immutable S3 version, not the mutable current key. */
export async function assertReviewedReadCode(input, s3) {
  const { bucket, key, version, sha256 } = input;
  if (typeof bucket !== "string" || bucket.length < 3 || bucket.length > 63
    || typeof key !== "string" || !key || key.length > 1_024
    || typeof version !== "string" || !version || version.length > 256
    || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("Reviewed private reader artifact coordinates are unavailable");
  }
  const result = await s3.send(new GetObjectCommand({
    Bucket: bucket, Key: key, VersionId: version,
  }));
  if (result.VersionId !== version || !result.Body
    || (result.ContentLength ?? 0) > MAX_ZIP_BYTES) {
    throw new Error("Reviewed private reader artifact version is unavailable");
  }
  const hash = createHash("sha256");
  const reader = result.Body.transformToWebStream().getReader();
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_ZIP_BYTES) throw new Error("Reviewed private reader artifact is oversized");
      hash.update(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (total < 4 || hash.digest("hex") !== sha256) {
    throw new Error("Reviewed private reader artifact digest mismatch");
  }
  return { bucket, key, version, sha256, bytes: total };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [bucket, key, version, sha256] = process.argv.slice(2);
  const s3 = new S3Client({});
  try {
    const reviewed = await assertReviewedReadCode({ bucket, key, version, sha256 }, s3);
    process.stdout.write(`Reviewed private reader artifact ${reviewed.version} (${reviewed.bytes} bytes)\n`);
  } finally { s3.destroy(); }
}

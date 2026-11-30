import { createHash } from "node:crypto";

/** Stable digest of one exact, JSON-safe attestation record. The digest binds
 * a response-loss status query to the create-once ledger reservation. */
export function providerMaterialRecordSha256(record: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") return Object.fromEntries(
      Object.entries(value).filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, item]) => [key, canonical(item)]));
    return value;
  };
  const serialized = JSON.stringify(canonical(record));
  if (!serialized || Buffer.byteLength(serialized, "utf8") > 256 * 1024)
    throw new Error("Provider material record unavailable");
  return createHash("sha256").update(serialized).digest("hex");
}

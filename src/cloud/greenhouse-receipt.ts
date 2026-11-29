import { z } from "zod";
import { officialJobKey, type OfficialJobIdentity } from "./durable-journal.js";
import type { VerifiedReceipt } from "./queued-run.js";

export const MAX_RECEIPT_TEXT = 8_000;
const greenhouseReceipt = z.strictObject({
  version: z.literal(1),
  job: z.strictObject({ provider: z.string(), employerId: z.string(), requisitionId: z.string() }),
  url: z.url(), confirmation: z.string().min(1).max(MAX_RECEIPT_TEXT),
});

export function receiptLine(text: string, requisitionId: string): string | undefined {
  const escaped = requisitionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const id = new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, "i");
  return text.split(/\r?\n/).map(line => line.trim()).find(line =>
    /\b(application|applied)\b.{0,100}\b(received|submitted|successful|successfully)\b/i.test(line)
    && id.test(line));
}

/** Checks the browser-saved receipt's structure and exact job. This is not
 * independent proof of an employer submission; trusted reconciliation requires
 * a separate first-party attestation as well. */
export class GreenhouseReceiptVerifier {
  async verify(receipt: VerifiedReceipt, expected: OfficialJobIdentity): Promise<boolean> {
    if (receipt.evidence.byteLength < 1 || receipt.evidence.byteLength > MAX_RECEIPT_TEXT) return false;
    try {
      const row = greenhouseReceipt.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true })
        .decode(receipt.evidence)));
      const url = new URL(row.url);
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      return expected.provider.toLowerCase() === "greenhouse"
        && officialJobKey(receipt.job) === officialJobKey(expected)
        && officialJobKey(row.job) === officialJobKey(expected)
        && ["boards.greenhouse.io", "job-boards.greenhouse.io"].includes(url.hostname)
        && url.protocol === "https:" && !url.port && !url.username && !url.password
        && parts[0]?.toLowerCase() === expected.employerId.toLowerCase()
        && parts[1] === "jobs" && parts[2] === expected.requisitionId
        && !!receiptLine(row.confirmation, expected.requisitionId);
    } catch { return false; }
  }
}

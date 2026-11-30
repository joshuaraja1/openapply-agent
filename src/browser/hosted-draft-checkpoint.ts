import type { BrowserContext } from "playwright";
import type { BrowserSnapshot } from "./actions.js";
import { captureApprovedHandoffTextEdits } from "../cloud/handoff-text-edits.js";
import { encodeHostedHandoff, type HostedHandoffState } from "../cloud/hosted-handoff-state.js";

/** Capture from the private owner context only. The caller provides the
 * expected posting and explicit field approvals from the signed-in handoff. */
export async function captureHostedDraftCheckpoint(input: {
  context: Pick<BrowserContext, "storageState">;
  baseline: BrowserSnapshot;
  edited: BrowserSnapshot;
  approvedNames: readonly string[];
  expectedFormUrl: string;
  binding: Pick<HostedHandoffState, "candidateId" | "runId" | "job" | "resumeSha256">;
  now?: Date;
}): Promise<HostedHandoffState> {
  if (input.baseline.url !== input.expectedFormUrl || input.edited.url !== input.expectedFormUrl) {
    throw new Error("Draft moved away from the authorized form");
  }
  // Capture the exact delta before taking a browser state snapshot. Keeping
  // the same form hash and URL is required again when replaying the draft.
  const edits = captureApprovedHandoffTextEdits(input.baseline, input.edited, input.approvedNames);
  const checkpoint: HostedHandoffState = {
    version: 1,
    ...input.binding,
    formUrl: input.expectedFormUrl,
    capturedAt: (input.now ?? new Date()).toISOString(),
    blockerCodes: ["user-draft"],
    browserState: await input.context.storageState(),
    ...edits,
  };
  const validated = encodeHostedHandoff(checkpoint);
  validated.fill(0);
  return checkpoint;
}

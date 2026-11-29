import type { AgentBrowser, BrowserControl, BrowserSnapshot } from "./actions.js";

export interface ManualFormChange {
  name: string;
  tag: string;
  type: string | null;
  before: string;
  after: string;
}

export interface LiveManualResume {
  /** Fresh references from the still-open browser, never from the checkpoint. */
  snapshot: BrowserSnapshot;
  /** Values a person changed. The caller must approve them before any submit. */
  changes: ManualFormChange[];
}

function identity(control: BrowserControl): string {
  return JSON.stringify([control.tag, control.role, control.name, control.type,
    control.required, control.options]);
}

function isReviewable(control: BrowserControl): boolean {
  if (control.tag === "textarea" || control.tag === "select") return true;
  return control.tag === "input" && [null, "text", "email", "tel", "url", "number", "search"]
    .includes(control.type?.toLowerCase() ?? null);
}

/**
 * Read the live DOM after a person edits a paused browser page. This never
 * navigates, fills, or submits. Values are returned for a separate signed-in
 * approval; they are not silently added to the candidate's facts.
 *
 * If the page changes its questions, submit controls, or visible text while
 * paused, the caller must start a new review rather than reuse stale consent.
 */
export async function resnapshotLiveManualEdits(
  browser: Pick<AgentBrowser, "snapshot">,
  checkpoint: BrowserSnapshot,
): Promise<LiveManualResume> {
  const fresh = await browser.snapshot();
  if (fresh.url !== checkpoint.url || fresh.title !== checkpoint.title
    || fresh.visibleText !== checkpoint.visibleText
    || fresh.controls.length !== checkpoint.controls.length) {
    throw new Error("Employer form changed during manual review");
  }
  const names = new Set<string>();
  const changes: ManualFormChange[] = [];
  for (let i = 0; i < fresh.controls.length; i++) {
    const before = checkpoint.controls[i]!;
    const after = fresh.controls[i]!;
    const key = identity(before);
    if (key !== identity(after) || names.has(key)) {
      throw new Error("Employer form controls changed or are ambiguous");
    }
    names.add(key);
    // Snapshot.value cannot represent checked state or prove an uploaded file.
    // Refuse these fields rather than treating a stale snapshot as approval.
    if (before.type && ["checkbox", "radio", "file", "password", "hidden"]
      .includes(before.type.toLowerCase())) {
      throw new Error("Manual review contains a control that needs a fresh approval flow");
    }
    if (before.value === after.value) continue;
    if (!isReviewable(before) || before.value === null || after.value === null) {
      throw new Error("Manual edit cannot be verified from the live form");
    }
    changes.push({ name: before.name, tag: before.tag, type: before.type,
      before: before.value, after: after.value });
  }
  return { snapshot: fresh, changes };
}

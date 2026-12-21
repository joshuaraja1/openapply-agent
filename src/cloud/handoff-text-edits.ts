import type { BrowserControl, BrowserSnapshot } from "../browser/actions.js";
import type { HostedHandoffState } from "./hosted-handoff-state.js";

export function exactHandoffTextField(snapshot: BrowserSnapshot, htmlName: string): BrowserControl {
  const matches = snapshot.controls.filter(control => control.reviewContext?.htmlName === htmlName);
  const field = matches[0];
  if (matches.length !== 1 || !field
    || !(field.tag === "textarea" || (field.tag === "input" && field.type === "text"))) {
    throw new Error("Handoff edit target is missing or unsafe");
  }
  return field;
}

/** Use only field names explicitly approved by the person editing the form.
 * Do not infer approval from the presence of a value in a browser snapshot. */
export function captureApprovedHandoffTextEdits(before: BrowserSnapshot, after: BrowserSnapshot,
  approvedNames: readonly string[]): Pick<HostedHandoffState, "formManifestHash" | "textEdits"> {
  if (!before.formManifestHash || before.formManifestHash !== after.formManifestHash
    || before.url !== after.url || approvedNames.length > 20
    || new Set(approvedNames).size !== approvedNames.length) {
    throw new Error("Handoff form or edit approval changed");
  }
  const textEdits: NonNullable<HostedHandoffState["textEdits"]> = [];
  for (const htmlName of approvedNames) {
    if (!/^[a-zA-Z0-9_.\[\]-]{1,150}$/.test(htmlName)) throw new Error("Invalid handoff edit name");
    const original = exactHandoffTextField(before, htmlName);
    const edited = exactHandoffTextField(after, htmlName);
    if (typeof edited.value !== "string" || edited.value.length > 4000) {
      throw new Error("Handoff edit value is unavailable");
    }
    if (original.value !== edited.value) textEdits.push({ htmlName, value: edited.value });
  }
  return { formManifestHash: before.formManifestHash, textEdits };
}

/** Recheck the exact form and field after each edit, before another value
 * is exposed to the page. The caller supplies its live browser/lease fence. */
export async function restoreApprovedHandoffTextEdits(state: Pick<HostedHandoffState,
  "formUrl" | "formManifestHash" | "textEdits">, initial: BrowserSnapshot, ports: {
  assertActive(): void | Promise<void>;
  fill(ref: string, value: string): Promise<BrowserSnapshot>;
}): Promise<BrowserSnapshot> {
  const edits = state.textEdits ?? [];
  let snapshot = initial;
  const assertForm = () => {
    if (snapshot.url !== state.formUrl || (edits.length && snapshot.formManifestHash !== state.formManifestHash)) {
      throw new Error("Handoff form no longer matches the approved edits");
    }
  };
  await ports.assertActive();
  assertForm();
  for (const edit of edits) {
    const target = exactHandoffTextField(snapshot, edit.htmlName);
    snapshot = await ports.fill(target.ref, edit.value);
    await ports.assertActive();
    assertForm();
    if (exactHandoffTextField(snapshot, edit.htmlName).value !== edit.value) {
      throw new Error("Handoff did not preserve the approved edit");
    }
  }
  if (edits.some(edit => exactHandoffTextField(snapshot, edit.htmlName).value !== edit.value)) {
    throw new Error("Handoff did not preserve all approved edits");
  }
  return snapshot;
}

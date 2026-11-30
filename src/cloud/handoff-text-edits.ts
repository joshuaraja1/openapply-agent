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

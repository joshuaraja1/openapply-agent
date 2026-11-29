import { createHash } from "node:crypto";
import type { Frame } from "playwright";
import { officialJobKey, type OfficialJobIdentity } from "../cloud/durable-journal.js";
import { exactClassicGreenhousePost } from "../cloud/reviewed-form-action.js";
import { isExactGreenhouseEmbed } from "./greenhouse-frame.js";

export interface GreenhouseQuestionChoice {
  id: string | null;
  label: string;
  value: string;
}

export interface GreenhouseQuestion {
  name: string;
  id: string | null;
  kind: "text" | "textarea" | "select" | "radio" | "checkbox" | "file";
  inputType: string | null;
  multiple: boolean;
  accept: string | null;
  group: string | null;
  label: string;
  question: string;
  required: boolean;
  choices: GreenhouseQuestionChoice[];
  fingerprint: string;
}

export interface GreenhouseQuestionSnapshot {
  jobKey: string;
  embedUrl: string;
  postUrl: string;
  /** Sorted hidden field identities. Hidden values are never captured. */
  hiddenNames: string[];
  formFingerprint: string;
  questions: GreenhouseQuestion[];
}

type RawQuestion = Omit<GreenhouseQuestion, "fingerprint">;

const sha256 = (value: unknown) => createHash("sha256")
  .update(JSON.stringify(value)).digest("hex");

function formDigest(input: { jobKey: string; embedUrl: string; postUrl: string;
  hiddenNames: readonly string[]; questions: readonly RawQuestion[] }): string {
  return sha256({ version: 1, jobKey: input.jobKey, embedUrl: input.embedUrl,
    postUrl: input.postUrl, hiddenNames: input.hiddenNames, questions: input.questions });
}

/** Recomputes the digest from the complete returned snapshot, without trusting
 * its claimed fingerprint. This is an integrity check, not owner attestation. */
export function greenhouseFormFingerprint(snapshot: Pick<GreenhouseQuestionSnapshot,
  "jobKey" | "embedUrl" | "postUrl" | "hiddenNames" | "questions">): string {
  const questions = snapshot.questions.map(({ fingerprint: _fingerprint, ...question }) => question);
  return formDigest({ ...snapshot, questions });
}

/**
 * Read-only description of one verified Greenhouse embed. The browser frame is
 * untrusted input: this result must never create a trusted prompt or authorize
 * an answer without separate owner attestation and run-state checks.
 */
export async function snapshotGreenhouseQuestions(frame: Frame, expected: {
  job: OfficialJobIdentity;
  embedUrl: string;
  postUrl: string;
}): Promise<GreenhouseQuestionSnapshot> {
  if (expected.job.provider !== "greenhouse"
    || expected.embedUrl.length > 4096 || expected.postUrl.length > 4096
    || frame.url() !== expected.embedUrl
    || !isExactGreenhouseEmbed(expected.embedUrl, {
      boardToken: expected.job.employerId,
      requisitionId: expected.job.requisitionId,
    })) throw new Error("Exact Greenhouse embed is unavailable");
  if (!exactClassicGreenhousePost(expected.postUrl, expected.job.employerId,
    expected.job.requisitionId)) throw new Error("Reviewed Greenhouse form action is unavailable");

  const raw = await frame.evaluate(() => {
    const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
    const valid = (value: string, max: number) => value.length > 0 && value.length <= max;
    const validIdentity = (value: string) => valid(value, 160) && value.trim().length > 0
      && !/[\u0000-\u001f\u007f]/.test(value);
    const forms = [...document.querySelectorAll("form")].filter(form =>
      form.querySelector("input:not([type=hidden]), select, textarea"));
    if (forms.length !== 1) throw new Error("Greenhouse form is missing or ambiguous");
    const form = forms[0]!;
    const visible = (element: Element) => {
      if (element.closest("[hidden], [aria-hidden=true], [inert]")) return false;
      const style = getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden"
        && element.getClientRects().length > 0;
    };
    const label = (element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) => {
      const labels = [...(element.labels ?? [])].map(item => normalize(item.textContent ?? ""))
        .filter(Boolean);
      if (labels.length === 1) return labels[0]!;
      if (labels.length > 1) throw new Error("Greenhouse field has ambiguous labels");
      const aria = normalize(element.getAttribute("aria-label") ?? "");
      if (aria) return aria;
      const references = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
      if (references.length) {
        const values = references.map(id => document.getElementById(id))
          .filter((item): item is HTMLElement => item !== null)
          .map(item => normalize(item.textContent ?? ""));
        if (values.length !== references.length) throw new Error("Greenhouse label reference changed");
        return normalize(values.join(" "));
      }
      return "";
    };
    const group = (element: Element) => {
      const fieldset = element.closest("fieldset");
      const legend = fieldset?.querySelector(":scope > legend");
      return normalize(legend?.textContent ?? "");
    };
    const controls = [...form.querySelectorAll("input, select, textarea")]
      .filter((item): item is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
        item instanceof HTMLInputElement || item instanceof HTMLSelectElement
        || item instanceof HTMLTextAreaElement);
    if (controls.length > 120) throw new Error("Greenhouse form has too many controls");
    const hiddenNames: string[] = [];
    const questions: Array<{ name: string; id: string | null; kind: string;
      inputType: string | null; multiple: boolean; accept: string | null;
      group: string | null; label: string;
      question: string; required: boolean; choices: Array<{ id: string | null;
        label: string; value: string }> }> = [];
    const grouped = new Map<string, typeof questions[number]>();
    const ids = new Set<string>();
    for (const control of controls) {
      const name = control.name;
      const id = control.id || null;
      if (!validIdentity(name) || (id && !validIdentity(id))) {
        throw new Error("Greenhouse field identity is missing or too long");
      }
      if (id) {
        if (ids.has(id)) throw new Error("Greenhouse field ID is duplicated");
        ids.add(id);
      }
      const type = control instanceof HTMLInputElement ? control.type.toLowerCase() : "";
      if (type === "hidden") { hiddenNames.push(name); continue; }
      if (["submit", "button", "reset", "image"].includes(type)) continue;
      if (!visible(control)) continue;
      const kind = control instanceof HTMLTextAreaElement ? "textarea"
        : control instanceof HTMLSelectElement ? "select"
          : type === "radio" || type === "checkbox" || type === "file" ? type : "text";
      if (control instanceof HTMLInputElement
        && !["radio", "checkbox", "file", "text", "email", "tel", "url", "number", "date"]
          .includes(type)) throw new Error("Unsupported Greenhouse field kind");
      const ownLabel = label(control);
      const groupLabel = group(control);
      const question = kind === "radio" || kind === "checkbox"
        ? groupLabel || ownLabel
        : groupLabel ? `${groupLabel} — ${ownLabel}` : ownLabel;
      if (!valid(question, 500) || !valid(ownLabel, 300)) {
        throw new Error("Greenhouse question is unlabeled or too long");
      }
      const required = control.required || control.getAttribute("aria-required") === "true";
      if (kind === "radio" || kind === "checkbox") {
        if (!valid(control.value, 160)) throw new Error("Greenhouse choice value is unavailable");
        const key = `${kind}:${name}`;
        let item = grouped.get(key);
        if (!item) {
          item = { name, id: null, kind, inputType: type, multiple: false,
            accept: null, group: groupLabel || null, label: groupLabel || ownLabel,
            question, required, choices: [] };
          grouped.set(key, item); questions.push(item);
        } else if (item.question !== question || !groupLabel) {
          throw new Error("Greenhouse choices have an ambiguous question");
        }
        item.required ||= required;
        if (!valid(ownLabel, 300) || item.choices.some(choice => choice.value === control.value)) {
          throw new Error("Greenhouse choice is unlabeled or duplicated");
        }
        item.choices.push({ id, label: ownLabel, value: control.value });
      } else if (kind === "select") {
        const select = control as HTMLSelectElement;
        const choices = [...select.options].map(option => ({ id: null,
          label: normalize(option.label || option.textContent || ""), value: option.value }));
        if (choices.length > 100 || choices.some(choice => !valid(choice.label, 300)
          || choice.value.length > 160)
          || new Set(choices.map(choice => choice.value)).size !== choices.length) {
          throw new Error("Greenhouse select choices are ambiguous");
        }
        questions.push({ name, id, kind, inputType: null, multiple: select.multiple,
          accept: null, group: groupLabel || null, label: ownLabel,
          question, required, choices });
      } else {
        questions.push({ name, id, kind,
          inputType: control instanceof HTMLInputElement ? type : null,
          multiple: control instanceof HTMLInputElement && type === "file" && control.multiple,
          accept: control instanceof HTMLInputElement && type === "file" ? control.accept : null,
          group: groupLabel || null, label: ownLabel,
          question, required, choices: [] });
      }
    }
    if (questions.length < 1 || questions.length > 80) {
      throw new Error("Greenhouse questions are missing or too numerous");
    }
    if (new Set(questions.map(item => item.name)).size !== questions.length) {
      throw new Error("Greenhouse question field names are duplicated");
    }
    return { documentUrl: document.URL, method: form.method.toLowerCase(), action: form.action,
      hiddenNames: hiddenNames.sort(), questions };
  });
  if (frame.url() !== expected.embedUrl || raw.documentUrl !== expected.embedUrl) {
    throw new Error("Greenhouse frame changed during question snapshot");
  }
  if (raw.method !== "post" || raw.action !== expected.postUrl) {
    throw new Error("Greenhouse form action changed");
  }
  const questions = raw.questions as RawQuestion[];
  const jobKey = officialJobKey(expected.job);
  const formFingerprint = formDigest({ jobKey, embedUrl: expected.embedUrl,
    postUrl: expected.postUrl, hiddenNames: raw.hiddenNames, questions });
  return { jobKey, embedUrl: expected.embedUrl, postUrl: expected.postUrl,
    hiddenNames: raw.hiddenNames,
    formFingerprint, questions: questions.map(question => ({ ...question,
      fingerprint: sha256({ version: 1, formFingerprint, question }) })) };
}

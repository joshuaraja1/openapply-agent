import type { Page } from "playwright";

export interface ModernGreenhousePreflight {
  kind: "scripted-form-unreviewed";
  comboboxes: { name: string; required: boolean; options: string[] }[];
  requiredTextareas: number;
  blockerCodes: string[];
}

/** Read-only inspection of the newer Greenhouse job-board form. A GET form
 * with a React submit handler is not the reviewed native POST contract. This
 * method never opens a combobox or clicks a control. */
export async function inspectModernGreenhouseForm(page: Page,
  expectedPostingUrl: string): Promise<ModernGreenhousePreflight | null> {
  const expected = new URL(expectedPostingUrl);
  if (expected.protocol !== "https:" || expected.hostname !== "job-boards.greenhouse.io"
    || new URL(page.url()).origin !== expected.origin
    || new URL(page.url()).pathname !== expected.pathname) return null;
  const form = page.locator("form#application-form");
  if (await form.count() !== 1 || !await form.isVisible()) return null;
  const details = await form.evaluate(element => {
    const form = element as HTMLFormElement;
    const combos = [...form.querySelectorAll('[role="combobox"]')].slice(0, 50);
    const visible = (node: Element) => {
      for (let current: Element | null = node; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (current.hasAttribute("hidden") || current.hasAttribute("inert")
          || style.display === "none" || style.visibility !== "visible") return false;
      }
      return true;
    };
    return {
      method: form.method.toLowerCase(), action: form.action,
      submitCount: [...form.querySelectorAll('button[type="submit"], input[type="submit"]')]
        .filter(visible).length,
      requiredTextareas: [...form.querySelectorAll('textarea[required], textarea[aria-required="true"]')]
        .filter(visible).length,
      comboboxes: combos.filter(visible).map(combo => {
        const labelledBy = combo.getAttribute("aria-labelledby")?.split(/\s+/)
          .map(id => document.getElementById(id)?.textContent?.trim() ?? "")
          .filter(Boolean).join(" ");
        const ownLabel = combo.id
          ? [...form.querySelectorAll("label")].find(label => label.htmlFor === combo.id)
            ?.textContent?.trim() : undefined;
        const controlled = combo.getAttribute("aria-controls");
        const list = controlled ? document.getElementById(controlled) : null;
        const options = list?.getAttribute("role") === "listbox"
          ? [...list.querySelectorAll('[role="option"]')].slice(0, 100)
            .filter(visible)
            .map(option => option.textContent?.trim().slice(0, 200) ?? "").filter(Boolean) : [];
        return { name: (combo.getAttribute("aria-label")?.trim() || labelledBy || ownLabel
          || "").slice(0, 200),
        required: combo.getAttribute("aria-required") === "true"
          || combo.hasAttribute("required"), options };
      }),
    };
  });
  if (details.method !== "get" || details.submitCount !== 1) return null;
  const action = new URL(details.action);
  const samePosting = action.origin === expected.origin && action.pathname === expected.pathname
    && !action.search && !action.hash;
  return { kind: "scripted-form-unreviewed", comboboxes: details.comboboxes,
    requiredTextareas: details.requiredTextareas,
    blockerCodes: ["modern-greenhouse-scripted-form",
      ...(!samePosting ? ["unsupported-submit-destination"] : []),
      ...(details.comboboxes.length ? ["custom-combobox-unreviewed"] : []),
      ...(details.requiredTextareas ? ["required-textarea-unreviewed"] : [])] };
}

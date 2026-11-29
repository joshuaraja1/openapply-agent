import type { BrowserContext, ElementHandle, Frame, Page } from "playwright";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { isExactGreenhouseEmbed } from "./greenhouse-frame.js";

export interface BrowserControl {
  ref: string;
  tag: string;
  role: string | null;
  name: string;
  type: string | null;
  value: string | null;
  required: boolean;
  options: string[];
  /** Browser-resolved form destination and HTML field identity. Older snapshots
   * lack this and cannot be reused for live manual resume. */
  reviewContext?: {
    htmlName: string | null;
    formAction: string | null;
    formMethod: string | null;
    formTarget: string | null;
    submitAction: string | null;
    submitMethod: string | null;
    submitTarget: string | null;
    formEncoding: string | null;
    formNoValidate: boolean | null;
    submitEncoding: string | null;
    submitNoValidate: boolean | null;
    optionValues: Array<{ label: string; value: string; disabled: boolean }>;
    constraints: Record<string, string | null>;
  };
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  controls: BrowserControl[];
  visibleText?: string;
  /** Hash of all form structure and payload-bearing controls, including hidden fields. */
  formManifestHash?: string;
}

async function usableApplicationFrame(handle: ElementHandle<HTMLIFrameElement>): Promise<boolean> {
  try {
    if (!await handle.isVisible()) return false;
    return await handle.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      if (bounds.width < 100 || bounds.height < 100) return false;
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (node.hasAttribute("hidden") || node.hasAttribute("inert")
          || node.getAttribute("aria-hidden") === "true") return false;
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility !== "visible"
          || Number(style.opacity) < 0.1) return false;
      }
      return true;
    });
  } catch { return false; }
}

export class AgentBrowser {
  private page: Page | undefined;
  private routingReady = false;
  private frameReadOnlyArmed = false;
  private blockedFrameWrites = 0;
  private generation = 0;
  private controls = new Map<string, ElementHandle<HTMLElement>>();
  private selectedFrame: { frame: Frame; iframe: ElementHandle<HTMLIFrameElement>;
    url: string; parentUrl: string;
    boardToken: string; requisitionId: string } | undefined;

  constructor(
    private readonly context: BrowserContext,
    private readonly allowedHosts: ReadonlySet<string>,
    private readonly approvedArtifacts: ReadonlyMap<string, string> = new Map(),
  ) {}

  currentUrl(): string {
    return this.requirePage().url();
  }

  /** A manual edit session must be fenced before its first employer navigation. */
  assertReadOnlyManualReview(): void {
    if (!this.frameReadOnlyArmed || this.blockedFrameWrites || this.context.serviceWorkers().length) {
      throw new Error("Manual review requires an active read-only network fence");
    }
  }

  /** Arm a one-way network write fence before loading an employer page. A
   * frame cannot be selected without this fence, since even a harmless-looking
   * button or field change can issue a script POST. The owned context must also
   * be created with serviceWorkers: "block". */
  async armReadOnlyFrameActions(): Promise<void> {
    if (this.frameReadOnlyArmed) return;
    if (this.page || this.context.pages().some(page => page.url() !== "about:blank")
      || this.context.serviceWorkers().length) {
      throw new Error("Read-only frame fence must be armed before navigation in a fresh context");
    }
    await this.context.routeWebSocket("**/*", socket => {
      this.blockedFrameWrites++;
      socket.close({ code: 1008, reason: "Read-only application frame" });
    });
    await this.context.route("**/*", async route => {
      if (this.selectedFrame || !["GET", "HEAD"].includes(route.request().method().toUpperCase())) {
        this.blockedFrameWrites++;
        await route.abort("blockedbyclient");
        return;
      }
      await route.fallback();
    });
    this.frameReadOnlyArmed = true;
  }

  async navigate(url: string): Promise<BrowserSnapshot> {
    const destination = new URL(url);
    if (destination.protocol !== "https:" || !this.allowedHosts.has(destination.hostname.toLowerCase())) {
      throw new Error("Navigation destination is outside the approved employer domain");
    }
    this.controls.clear();
    this.selectedFrame = undefined;
    this.generation += 1;
    if (!this.routingReady) {
      await this.context.route("**/*", async (route) => {
        const request = route.request();
        if (request.isNavigationRequest()) {
          const target = new URL(request.url());
          if (target.protocol !== "https:" || !this.allowedHosts.has(target.hostname.toLowerCase())) {
            await route.abort();
            return;
          }
        }
        await route.fallback();
      });
      this.routingReady = true;
    }
    this.page ??= await this.context.newPage();
    await this.page.goto(destination.href, { waitUntil: "domcontentloaded" });
    this.assertAllowedPage();
    return this.snapshot();
  }

  /** Select exactly one visible Greenhouse application iframe after the caller
   * has bound its board and requisition to an official API posting. This only
   * enables read/fill actions; final submission needs a separate reviewed path. */
  async selectVerifiedGreenhouseFrame(expected: { boardToken: string;
    requisitionId: string }): Promise<BrowserSnapshot> {
    if (!this.frameReadOnlyArmed) throw new Error("Read-only frame fence was not armed");
    const page = this.requirePage();
    this.assertAllowedPage();
    this.controls.clear();
    this.selectedFrame = undefined;
    this.generation += 1;
    if (!this.allowedHosts.has("job-boards.greenhouse.io")) {
      throw new Error("Greenhouse frame host is not approved");
    }
    const matches: Array<{ frame: Frame; iframe: ElementHandle<HTMLIFrameElement> }> = [];
    for (const handle of await page.locator("iframe").elementHandles()) {
      const iframe = handle as ElementHandle<HTMLIFrameElement>;
      if (!await usableApplicationFrame(iframe)) continue;
      const src = await handle.getAttribute("src");
      if (!src) continue;
      const resolved = new URL(src, page.url()).href;
      if (!isExactGreenhouseEmbed(resolved, expected)) continue;
      const frame = await handle.contentFrame();
      if (!frame || frame.parentFrame() !== page.mainFrame()
        || frame.url() !== resolved || !isExactGreenhouseEmbed(frame.url(), expected)) continue;
      matches.push({ frame, iframe });
    }
    if (matches.length !== 1) throw new Error("Verified Greenhouse frame is missing or ambiguous");
    this.selectedFrame = { ...matches[0]!, url: matches[0]!.frame.url(), parentUrl: page.url(),
      boardToken: expected.boardToken, requisitionId: expected.requisitionId };
    return this.snapshot();
  }

  async snapshot(): Promise<BrowserSnapshot> {
    const page = this.requirePage();
    this.assertAllowedPage();
    this.controls.clear();
    this.generation += 1;
    if (this.frameReadOnlyArmed && this.blockedFrameWrites) {
      throw new Error("Application page attempted network activity in read-only frame mode");
    }
    const surface = this.selectedFrame ? await this.assertSelectedFrame() : page;
    const pageText = await surface.evaluate(() => {
      const text = document.body?.innerText ?? "";
      return { text: text.slice(0, 50_000), overflow: text.length > 50_000 };
    });
    if (pageText.overflow) throw new Error("Application page text exceeds the safe snapshot limit");
    const visibleText = pageText.text;
    const formManifest = await surface.evaluate(() => {
      function visible(element: Element): boolean {
        if (!element.getClientRects().length) return false;
        for (let node: Element | null = element; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (node.hasAttribute("hidden") || node.hasAttribute("inert")
            || style.display === "none" || style.visibility !== "visible") return false;
        }
        return true;
      }
      const roots: Array<Document | ShadowRoot> = [document];
      const elements: Element[] = [];
      while (roots.length) {
        const root = roots.shift()!;
        for (const element of root.querySelectorAll("*")) {
          elements.push(element);
          if (element.shadowRoot) roots.push(element.shadowRoot);
        }
      }
      return elements.filter(element => element.matches("form, input, textarea, select, button"))
        .map(element => {
          if (element instanceof HTMLFormElement) return {
            tag: "form", id: element.id, action: element.action, method: element.method,
            target: element.target, encoding: element.enctype, noValidate: element.noValidate,
          };
          const field = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement;
          const isReviewable = visible(element) && (element instanceof HTMLTextAreaElement
            || element instanceof HTMLSelectElement || element instanceof HTMLInputElement
            && ["text", "email", "tel", "url", "number", "search"].includes(element.type));
          return {
            tag: element.tagName.toLowerCase(), name: field.getAttribute("name"),
            type: "type" in field ? field.type : null, formAction: field.form?.action ?? null,
            formMethod: field.form?.method ?? null, formTarget: field.form?.target ?? null,
            // Hidden and stateful fields may alter the request payload without
            // appearing among visible controls. Bind their live state exactly.
            value: isReviewable ? null : "value" in field ? field.value : null,
            checked: element instanceof HTMLInputElement ? element.checked : null,
            files: element instanceof HTMLInputElement && element.type === "file"
              ? Array.from(element.files ?? [], file => [file.name, file.size, file.lastModified]) : null,
            disabled: "disabled" in field ? field.disabled : null,
            readOnly: "readOnly" in field ? field.readOnly : null,
            required: "required" in field ? field.required : null,
            options: element instanceof HTMLSelectElement
              ? Array.from(element.options, option => [option.label, option.value, option.disabled]) : null,
            pattern: field.getAttribute("pattern"), min: field.getAttribute("min"),
            max: field.getAttribute("max"), step: field.getAttribute("step"),
            accept: field.getAttribute("accept"), multiple: field.getAttribute("multiple"),
            minLength: field.getAttribute("minlength"), maxLength: field.getAttribute("maxlength"),
            submitAction: element instanceof HTMLButtonElement || element instanceof HTMLInputElement
              ? (field as HTMLButtonElement | HTMLInputElement).formAction : null,
            submitMethod: element instanceof HTMLButtonElement || element instanceof HTMLInputElement
              ? (field as HTMLButtonElement | HTMLInputElement).formMethod : null,
            submitTarget: element instanceof HTMLButtonElement || element instanceof HTMLInputElement
              ? (field as HTMLButtonElement | HTMLInputElement).formTarget : null,
          };
        });
    });
    const formManifestHash = createHash("sha256").update(JSON.stringify(formManifest)).digest("hex");
    const handles = await surface.locator("a, button, input, textarea, select, [role=button]").elementHandles();
    const controls: BrowserControl[] = [];
    for (const handle of handles) {
      if (!(await handle.isVisible())) continue;
      const ref = `${this.generation}:${controls.length}`;
      const tag = await handle.evaluate((element) => (element as Element).tagName.toLowerCase());
      const role = await handle.getAttribute("role");
      const metadata = await handle.evaluate((element) => {
        const domElement = element as Element;
        const field = element as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
        const formControl = element as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement;
        const form = "form" in formControl ? formControl.form : null;
        const isSubmit = ["BUTTON", "INPUT"].includes(domElement.tagName)
          && formControl.type === "submit";
        const labelNode = field.labels?.[0]?.cloneNode(true) as HTMLElement | undefined;
        labelNode?.querySelectorAll("input, select, textarea, button").forEach((control) => control.remove());
        const label = labelNode?.textContent?.trim();
        return {
          label: label ?? field.getAttribute("aria-label") ?? field.getAttribute("placeholder")
            ?? field.getAttribute("name") ?? field.textContent ?? "",
          required: field.matches(":required") || field.getAttribute("aria-required") === "true",
          options: field.tagName === "SELECT"
            ? Array.from((field as HTMLSelectElement).options, (option) => option.label.trim()) : [],
          value: field.tagName === "INPUT" && ["password", "hidden"].includes((field as HTMLInputElement).type)
            ? null : "value" in field ? field.value : null,
          reviewContext: {
            htmlName: domElement.getAttribute("name"),
            formAction: form?.action ?? null,
            formMethod: form?.method.toLowerCase() ?? null,
            formTarget: form?.target ?? null,
            submitAction: isSubmit ? (formControl as HTMLInputElement | HTMLButtonElement).formAction : null,
            submitMethod: isSubmit ? (formControl as HTMLInputElement | HTMLButtonElement).formMethod.toLowerCase() : null,
            submitTarget: isSubmit ? (formControl as HTMLInputElement | HTMLButtonElement).formTarget : null,
            formEncoding: form?.enctype ?? null,
            formNoValidate: form?.noValidate ?? null,
            submitEncoding: isSubmit ? (formControl as HTMLInputElement | HTMLButtonElement).formEnctype : null,
            submitNoValidate: isSubmit ? (formControl as HTMLInputElement | HTMLButtonElement).formNoValidate : null,
            optionValues: field.tagName === "SELECT"
              ? Array.from((field as HTMLSelectElement).options, option => ({
                label: option.label.trim(), value: option.value, disabled: option.disabled,
              })) : [],
            constraints: Object.fromEntries(["pattern", "min", "max", "step", "accept", "multiple",
              "minlength", "maxlength", "readonly", "disabled", "autocomplete"].map(attribute =>
              [attribute, domElement.getAttribute(attribute)])),
          },
        };
      });
      const name = metadata.label;
      const type = await handle.getAttribute("type");
      const value = metadata.value;
      this.controls.set(ref, handle as ElementHandle<HTMLElement>);
      controls.push({ ref, tag, role, name: name.trim(), type, value,
        required: metadata.required, options: metadata.options,
        reviewContext: metadata.reviewContext });
    }
    return { url: this.selectedFrame?.url ?? page.url(), title: await page.title(), controls,
      visibleText, formManifestHash };
  }

  async act(ref: string, action: "click" | "fill" | "select" | "upload", value?: string): Promise<BrowserSnapshot> {
    const page = this.requirePage();
    if (this.selectedFrame) await this.assertSelectedFrame();
    const handle = this.controls.get(ref);
    if (!handle || !ref.startsWith(`${this.generation}:`)) throw new Error("Stale browser control reference");
    this.controls.clear();
    this.generation += 1;
    if (!(await handle.evaluate((element) => element.isConnected))) throw new Error("Browser control changed; take a new snapshot");
    const existingPages = new Set(this.context.pages());
    if (action === "click") {
      const type = await handle.getAttribute("type");
      const label = ((await handle.getAttribute("aria-label")) ?? (await handle.innerText().catch(() => ""))).trim();
      if (type === "submit" || /\b(submit|apply now|send application)\b/i.test(label)) {
        throw new Error("Submission requires a separate approved action");
      }
      await handle.click();
    } else if (action === "fill" && value !== undefined) {
      await handle.fill(value);
      if (await handle.inputValue() !== value) throw new Error("Form value was not accepted");
    }
    else if (action === "select" && value !== undefined) {
      await handle.selectOption({ label: value });
      const selected = await handle.evaluate((element) => (element as HTMLSelectElement).selectedOptions[0]?.label.trim());
      if (selected !== value) throw new Error("Selected option was not accepted");
    }
    else if (action === "upload" && value !== undefined) {
      const expectedHash = this.approvedArtifacts.get(resolve(value));
      if (!expectedHash) throw new Error("Upload artifact is not approved for this application");
      const bytes = await readFile(value);
      const actualHash = createHash("sha256").update(bytes).digest("hex");
      if (actualHash !== expectedHash) throw new Error("Upload artifact changed after verification");
      await handle.setInputFiles({ name: basename(value), mimeType: "application/pdf", buffer: bytes });
    }
    else throw new Error("This browser action requires a value");
    const pages = this.context.pages();
    const popup = pages.find((candidate) => !existingPages.has(candidate) && !candidate.isClosed());
    if (popup) {
      if (this.selectedFrame) {
        await popup.close();
        throw new Error("Embedded form opened another page");
      }
      this.page = popup;
    }
    this.assertAllowedPage();
    if (this.selectedFrame) await this.assertSelectedFrame();
    return this.snapshot();
  }

  private accountForm(snapshot: BrowserSnapshot, kind: "login" | "registration") {
    const controls = snapshot.controls;
    const one = (pattern: RegExp) => {
      const matches = controls.filter((control) => control.tag === "input" && pattern.test(control.name.trim()));
      if (matches.length !== 1) throw new Error("Portal credential form is ambiguous");
      return matches[0]!;
    };
    const email = one(/^(email|email address|e-mail)$/i);
    const password = one(kind === "registration" ? /^(password|create password)$/i
      : /^(password|account password)$/i);
    const confirmation = kind === "registration"
      ? one(/^(confirm password|password confirmation|re-enter password)$/i) : undefined;
    if (password.type !== "password" || (confirmation && confirmation.type !== "password")) {
      throw new Error("Portal password fields are not protected inputs");
    }
    const submit = controls.filter((control) => control.tag === "button"
      && (kind === "registration" ? /^(create account|sign up|register)$/i
        : /^(sign in|log in|login)$/i).test(control.name.trim()));
    if (submit.length !== 1 || /\b(captcha|verify you are human|security question|i agree|by (?:creating|registering|signing up|clicking)\b.{0,160}\b(?:agree|accept)|agree to (?:the )?(?:terms|privacy)|accept (?:the )?(?:terms|privacy))\b/i
      .test(snapshot.visibleText ?? "") || controls.some((control) => control.required
        && control.tag !== "button" && ![email, password, confirmation].includes(control))) {
      throw new Error("Portal credential form requires human review");
    }
    return { email, password, confirmation, submit: submit[0]! };
  }

  private async assertCredentialFormTarget(
    ref: string, fields: readonly BrowserControl[],
  ): Promise<ElementHandle<HTMLElement>> {
    const handle = this.controls.get(ref);
    if (!handle || !(await handle.evaluate((element) => element.isConnected))) {
      throw new Error("Portal credential submit control changed");
    }
    const formTarget = await handle.evaluate((element) => {
      const form = (element as HTMLButtonElement).form;
      return form ? { method: form.method.toLowerCase(), action: form.action } : null;
    });
    // Script-only login flows do not expose a destination that can be checked.
    if (!formTarget) throw new Error("Portal credential form requires human review");
    const destination = new URL(formTarget.action);
    const current = new URL(this.currentUrl());
    if (formTarget.method !== "post" || destination.protocol !== "https:"
      || destination.username || destination.password || destination.origin !== current.origin) {
      throw new Error("Portal credential form has an unsafe submission destination");
    }
    for (const field of fields) {
      const input = this.controls.get(field.ref);
      if (!input || !(await input.evaluate((element, button) =>
        (element as HTMLInputElement).form === (button as HTMLButtonElement).form, handle))) {
        throw new Error("Portal credential fields belong to another form");
      }
    }
    return handle;
  }

  private async submitAccountForm(kind: "login" | "registration", email: string, password: string) {
    if (this.selectedFrame) throw new Error("Embedded frame authentication requires human review");
    if (!email || !password) throw new Error("Portal credentials are unavailable");
    let snapshot = await this.snapshot();
    const initial = this.accountForm(snapshot, kind);
    await this.assertCredentialFormTarget(initial.submit.ref,
      [initial.email, initial.password, ...(initial.confirmation ? [initial.confirmation] : [])]);
    for (const field of ["email", "password", ...(kind === "registration" ? ["confirmation"] as const : [])] as const) {
      const controls = this.accountForm(snapshot, kind);
      snapshot = await this.act(controls[field]!.ref, "fill", field === "email" ? email : password);
    }
    const controls = this.accountForm(snapshot, kind);
    if (controls.email.value !== email) throw new Error("Portal credential form changed during fill");
    const handle = await this.assertCredentialFormTarget(controls.submit.ref,
      [controls.email, controls.password, ...(controls.confirmation ? [controls.confirmation] : [])]);
    this.controls.clear();
    this.generation += 1;
    await handle.click();
    this.assertAllowedPage();
    return this.snapshot();
  }

  async authenticate(email: string, password: string): Promise<BrowserSnapshot> {
    return this.submitAccountForm("login", email, password);
  }

  async register(email: string, password: string): Promise<BrowserSnapshot> {
    return this.submitAccountForm("registration", email, password);
  }

  async submit(ref: string, expectedConfirmation: string): Promise<string> {
    if (this.selectedFrame) throw new Error("Embedded frame submission requires a reviewed adapter");
    if (!expectedConfirmation.trim()) throw new Error("Expected employer confirmation is required");
    const page = this.requirePage();
    const handle = this.controls.get(ref);
    if (!handle || !ref.startsWith(`${this.generation}:`)) throw new Error("Stale browser control reference");
    this.controls.clear();
    this.generation += 1;
    if (!(await handle.evaluate((element) => element.isConnected))) throw new Error("Submit control changed");
    const type = await handle.getAttribute("type");
    const label = ((await handle.getAttribute("aria-label")) ?? (await handle.innerText().catch(() => ""))).trim();
    if (type !== "submit" && !/\b(submit|apply now|send application)\b/i.test(label)) {
      throw new Error("Selected control is not a submit action");
    }
    if (await page.getByText(expectedConfirmation, { exact: false }).filter({ visible: true }).count()) {
      throw new Error("Confirmation was already visible before submission");
    }
    const existingPages = new Set(this.context.pages());
    await handle.click();
    const popup = this.context.pages().find((candidate) => !existingPages.has(candidate) && !candidate.isClosed());
    if (popup) this.page = popup;
    this.assertAllowedPage();
    const confirmation = this.requirePage().getByText(expectedConfirmation, { exact: false })
      .filter({ visible: true }).first();
    await confirmation.waitFor({ timeout: 10000 });
    return (await confirmation.innerText()).trim();
  }

  async receiptContext(): Promise<string> {
    if (this.selectedFrame) throw new Error("Embedded frame receipt requires a reviewed adapter");
    this.assertAllowedPage();
    const text = await this.requirePage().evaluate(() => document.body?.innerText ?? "");
    if (text.length > 8_000) throw new Error("Employer receipt text exceeds the verification limit");
    return text;
  }

  /** Owner-only final-click preparation. The caller must persist its intent first. */
  async prepareFinalClick(ref: string): Promise<{ page: Page; click: (timeoutMs?: number) => Promise<void> }> {
    if (this.selectedFrame) throw new Error("Embedded frame submission requires a reviewed adapter");
    const page = this.requirePage();
    const handle = this.controls.get(ref);
    if (!handle || !ref.startsWith(`${this.generation}:`)) throw new Error("Stale browser control reference");
    if (!(await handle.evaluate((element) => element.isConnected))) throw new Error("Submit control changed");
    const type = await handle.getAttribute("type");
    const label = ((await handle.getAttribute("aria-label")) ?? (await handle.innerText().catch(() => ""))).trim();
    if (type !== "submit" && !/\b(submit|apply now|send application)\b/i.test(label)) {
      throw new Error("Selected control is not a submit action");
    }
    return { page, click: async (timeoutMs?: number) => {
      this.controls.clear();
      this.generation += 1;
      await handle.click(timeoutMs === undefined ? {} : { timeout: timeoutMs });
    } };
  }

  ownedPage(): Page {
    return this.requirePage();
  }

  private requirePage(): Page {
    if (!this.page) throw new Error("Navigate to an approved page first");
    return this.page;
  }

  private assertAllowedPage(): void {
    const page = this.requirePage();
    const current = new URL(page.url());
    if (current.protocol !== "https:" || !this.allowedHosts.has(current.hostname.toLowerCase())) {
      throw new Error("Browser left the approved employer domain");
    }
  }

  private async assertSelectedFrame(): Promise<Frame> {
    const selected = this.selectedFrame;
    const page = this.requirePage();
    let source: string | null = null;
    let visible = false;
    try {
      source = selected ? await selected.iframe.getAttribute("src") : null;
      visible = selected ? await usableApplicationFrame(selected.iframe) : false;
    } catch { /* A detached iframe is no longer trusted. */ }
    let resolved: string | undefined;
    try { resolved = source ? new URL(source, page.url()).href : undefined; }
    catch { /* A malformed iframe source is no longer trusted. */ }
    if (!selected || !visible || resolved !== selected.url || page.url() !== selected.parentUrl
      || selected.frame.parentFrame() !== page.mainFrame()
      || selected.frame.url() !== selected.url
      || !isExactGreenhouseEmbed(selected.frame.url(), selected)) {
      this.controls.clear();
      this.generation += 1;
      throw new Error("Verified Greenhouse frame changed");
    }
    return selected.frame;
  }
}

import { parse, type DefaultTreeAdapterMap } from "parse5";
import type { OfficialJobIdentity } from "./durable-journal.js";
import type { EmployerPostResponse } from "./trusted-employer-post.js";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const MAX_RESPONSE_BYTES = 32 * 1024;
const errorText = /\b(?:validation errors?|please (?:correct|fix)|invalid (?:email|phone|field)|error submitting)\b/i;
const exactSuccess = (id: string) => new RegExp(
  `^Application (?:received|submitted successfully) for requisition ${id}[.!]?$`, "i");

function children(node: Node): Node[] {
  return "childNodes" in node ? node.childNodes : [];
}

const attestationTags = new Set(["html", "head", "body", "main", "h1", "h2", "p"]);

// Static HTML cannot prove computed visibility. Accept only a deliberately
// small, unstyled response tree; unfamiliar markup remains uncertain.
function simpleAttestationTree(node: Node): boolean {
  if ("tagName" in node && (!attestationTags.has(node.tagName) || node.attrs.length)) return false;
  return children(node).every(simpleAttestationTree);
}

function elements(node: Node, tag: string): Element[] {
  const found: Element[] = [];
  if ("tagName" in node && node.tagName === tag) found.push(node);
  for (const child of children(node)) found.push(...elements(child, tag));
  return found;
}

function hidden(node: Element): boolean {
  return node.attrs.some(attr => attr.name === "hidden"
    || (attr.name === "aria-hidden" && attr.value.toLowerCase() === "true")
    || (attr.name === "style" && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attr.value)));
}

function visibleElements(node: Node, tag: string): Element[] {
  if ("tagName" in node && hidden(node)) return [];
  const found: Element[] = [];
  if ("tagName" in node && node.tagName === tag) found.push(node);
  for (const child of children(node)) found.push(...visibleElements(child, tag));
  return found;
}

function visibleText(node: Node): string {
  if ("value" in node) return node.value;
  if ("tagName" in node && (["script", "style", "template", "noscript"].includes(node.tagName)
    || hidden(node))) return "";
  return children(node).map(visibleText).join(" ");
}

/** A deliberately narrow first-party response shape. Greenhouse lets each
 * employer customize its confirmation page, so unrecognized pages remain
 * uncertain until a consented fixture supports a provider-specific parser. */
export async function parseGreenhouseFirstPartyConfirmation(response: EmployerPostResponse,
  expected: OfficialJobIdentity): Promise<{ job: OfficialJobIdentity; confirmation: string } | null> {
  if (expected.provider.toLowerCase() !== "greenhouse"
    || !/^[a-zA-Z0-9_-]{1,80}$/.test(expected.employerId)
    || !/^\d{1,20}$/.test(expected.requisitionId)
    || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300
    || !/^text\/html(?:\s*;\s*charset=utf-8)?$/i.test(response.contentType ?? "")
    || response.body.byteLength < 1 || response.body.byteLength > MAX_RESPONSE_BYTES) return null;
  try {
    const url = new URL(response.url);
    if (url.protocol !== "https:" || !["boards.greenhouse.io", "job-boards.greenhouse.io"]
      .includes(url.hostname) || url.port || url.username || url.password || url.search || url.hash
      || url.pathname !== `/${expected.employerId}/jobs/${expected.requisitionId}/apply`) return null;
    const html = new TextDecoder("utf-8", { fatal: true }).decode(response.body);
    if (html.includes("\0")) return null;
    const document = parse(html);
    const body = elements(document, "body")[0];
    if (!body || !simpleAttestationTree(document)) return null;
    const text = visibleText(body).replace(/\s+/g, " ").trim();
    if (errorText.test(text)) return null;
    const lines = [...visibleElements(body, "h1"), ...visibleElements(body, "h2")]
      .map(node => visibleText(node).replace(/\s+/g, " ").trim())
      .filter(Boolean);
    if (lines.length !== 1) return null;
    const confirmation = lines[0]!;
    if (!exactSuccess(expected.requisitionId).test(confirmation)
      || text !== confirmation
      || confirmation.length > 2_000) return null;
    return { job: expected, confirmation };
  } catch { return null; }
}


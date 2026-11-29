import { OAuth2Client } from "google-auth-library";
import type { MailboxMessage } from "./email-code.js";
import type { GmailWatchTransport, PubSubIdentityVerifier } from "./gmail-watch.js";

type Fetcher = typeof fetch;

async function responseJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    if (response.status === 404) throw new Error("Gmail history HTTP 404");
    throw new Error(`Gmail API HTTP ${response.status}`);
  }
  const limit = 2_000_000;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw new Error("Gmail response too large");
  if (!response.body) throw new Error("Gmail response has no body");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      total += item.value.byteLength;
      if (total > limit) throw new Error("Gmail response too large");
      parts.push(item.value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Gmail API response");
  return value as Record<string, unknown>;
}
function cursor(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value)) throw new Error("Invalid Gmail history cursor");
  return value;
}
function ids(items: unknown): string[] {
  if (items === undefined) return [];
  if (!Array.isArray(items) || items.length > 500) throw new Error("Invalid Gmail message list");
  return items.map((item) => {
    const id = object(item).id;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) throw new Error("Invalid Gmail message ID");
    return id;
  });
}
function pageToken(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.length > 2000) throw new Error("Invalid Gmail page token");
  return value;
}
function header(headers: Array<{ name: string; value: string }>, name: string): string {
  return headers.find((entry) => entry.name.toLowerCase() === name)?.value ?? "";
}
function textPayload(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const part = payload as { mimeType?: string; body?: { data?: string }; parts?: unknown[] };
  if (part.mimeType === "text/plain" && part.body?.data)
    return Buffer.from(part.body.data, "base64url").toString("utf8").slice(0, 50_000);
  return (part.parts ?? []).map(textPayload).join("\n").slice(0, 50_000);
}

/** REST contracts follow Gmail users.watch, users.history.list and users.messages.*. */
export class GmailRestWatchTransport implements GmailWatchTransport {
  constructor(private readonly accessToken: (() => Promise<string>) | undefined,
    private readonly fetcher: Fetcher = fetch) {}

  async connected(): Promise<boolean> {
    if (!this.accessToken) return false;
    try { return Boolean(await this.accessToken()); }
    catch (error) {
      if (error instanceof Error && /OAuth consent is required|not configured/.test(error.message)) return false;
      throw error;
    }
  }

  private async request(path: string, method = "GET", body?: unknown): Promise<Record<string, unknown>> {
    if (!this.accessToken) throw new Error("Gmail OAuth consent is required");
    const token = await this.accessToken();
    if (!token || /[\r\n]/.test(token)) throw new Error("Gmail OAuth consent is required");
    const response = await this.fetcher(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
      method, headers: { Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    return object(await responseJson(response));
  }

  async watch(topicName: string): Promise<{ historyId: string; expiration: string }> {
    const response = await this.request("watch", "POST", { topicName, labelIds: ["INBOX"],
      labelFilterBehavior: "INCLUDE" });
    return { historyId: cursor(response.historyId), expiration: cursor(response.expiration) };
  }

  async history(startHistoryId: string, page?: string): Promise<{
    historyId: string; messageIds: string[]; nextPageToken?: string;
  }> {
    const query = new URLSearchParams({ startHistoryId: cursor(startHistoryId),
      maxResults: "100", historyTypes: "messageAdded" });
    if (page) query.set("pageToken", page);
    const response = await this.request(`history?${query}`);
    const history = response.history;
    if (history !== undefined && (!Array.isArray(history) || history.length > 500))
      throw new Error("Invalid Gmail history response");
    const messageIds = (history as unknown[] | undefined ?? []).flatMap((item) => {
      const added = object(item).messagesAdded;
      if (added === undefined) return [];
      if (!Array.isArray(added) || added.length > 500) throw new Error("Invalid Gmail history messages");
      return added.map((entry) => {
        const id = object(object(entry).message).id;
        if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) {
          throw new Error("Invalid Gmail history message ID");
        }
        return id;
      });
    });
    const next = pageToken(response.nextPageToken);
    return { historyId: cursor(response.historyId), messageIds,
      ...(next ? { nextPageToken: next } : {}) };
  }

  async recent(page?: string): Promise<{ messageIds: string[]; nextPageToken?: string }> {
    const query = new URLSearchParams({ maxResults: "100", labelIds: "INBOX" });
    if (page) query.set("pageToken", page);
    const response = await this.request(`messages?${query}`);
    const next = pageToken(response.nextPageToken);
    return { messageIds: ids(response.messages), ...(next ? { nextPageToken: next } : {}) };
  }

  async message(id: string): Promise<MailboxMessage> {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(id)) throw new Error("Invalid Gmail message ID");
    const response = await this.request(`messages/${encodeURIComponent(id)}?format=full`);
    if (response.id !== id || typeof response.internalDate !== "string")
      throw new Error("Gmail message identity is invalid");
    const received = new Date(Number(response.internalDate));
    if (!Number.isFinite(received.getTime())) throw new Error("Gmail message date is invalid");
    const payload = object(response.payload);
    const rawHeaders = payload.headers;
    if (!Array.isArray(rawHeaders) || rawHeaders.length > 100) throw new Error("Gmail headers are invalid");
    const headers = rawHeaders.map((item) => {
      const value = object(item);
      if (typeof value.name !== "string" || typeof value.value !== "string")
        throw new Error("Gmail header is invalid");
      return { name: value.name, value: value.value };
    });
    return { id, receivedAt: received.toISOString(), from: header(headers, "from"),
      to: header(headers, "to").split(",").map((value) => value.trim()),
      subject: header(headers, "subject"), bodyText: textPayload(payload) };
  }
}

/** Uses Google's maintained verifier for signature, issuer, audience and expiry. */
export class GooglePubSubIdentityVerifier implements PubSubIdentityVerifier {
  private readonly client = new OAuth2Client();
  async verify(jwt: string, audience: string): Promise<{
    email: string; email_verified: boolean; aud: string;
  }> {
    const ticket = await this.client.verifyIdToken({ idToken: jwt, audience });
    const payload = ticket.getPayload();
    if (!payload || typeof payload.email !== "string" || payload.email_verified !== true
      || payload.aud !== audience) throw new Error("Pub/Sub identity token is invalid");
    return { email: payload.email, email_verified: true, aud: payload.aud };
  }
}

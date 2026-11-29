import type { ApplicationStateStore } from "../storage/contracts.js";
import { selectEmailCode, type MailboxMessage } from "./email-code.js";

/** A provider returns messages; a change notification is only a hint to poll it. */
export interface VerificationMailboxProvider {
  listSince(isoTime: string): Promise<MailboxMessage[]>;
}

export interface VerificationRequest {
  id: string;
  tenantId: string;
  applicationId: string;
  accountEmail: string;
  company: string;
  portalHost: string;
  purpose: string;
  requestedAt: string;
  expiresAt: string;
  allowedSenderDomains: string[];
  /** An application-specific token printed in the message, if the site supplies one. */
  correlationTag?: string;
}

export interface VerificationRecord extends VerificationRequest {
  status: "pending" | "ready" | "consumed" | "expired" | "ambiguous";
  messageId?: string;
  /** Short-lived secret. The supplied state store must encrypt this at rest. */
  code?: string;
}

export interface VerificationState {
  requests: VerificationRecord[];
  processedEventIds: string[];
}

const STATE_KEY = "verification-requests-v1";
const MAX_REQUESTS = 500;

function keyOf(request: VerificationRequest): string {
  return [request.tenantId, request.accountEmail.toLowerCase(), request.portalHost.toLowerCase(),
    request.company.toLowerCase()].join("\0");
}

function requireDate(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error("Invalid verification timestamp");
  return parsed;
}

function validRequest(request: VerificationRequest): void {
  if (!request.id || !request.tenantId || !request.applicationId || !request.company.trim()
    || !request.portalHost.trim() || !request.purpose.trim()
    || !/^\S+@\S+\.\S+$/.test(request.accountEmail)
    || !request.allowedSenderDomains.length
    || request.allowedSenderDomains.some((domain) => !/^\*?\.?[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain))
    || request.correlationTag?.length === 0 || (request.correlationTag?.length ?? 0) > 128) {
    throw new Error("Invalid verification request");
  }
  const duration = requireDate(request.expiresAt) - requireDate(request.requestedAt);
  if (duration < 30_000 || duration > 900_000) throw new Error("Invalid verification expiry");
}

function includesTag(message: MailboxMessage, tag: string): boolean {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}_-])${escaped}(?=$|[^\\p{L}\\p{N}_-])`, "u")
    .test(`${message.subject}\n${message.bodyText}`);
}

/**
 * Durable, mailbox-independent request registry. `store` must be encrypted and
 * provide cross-process compare-and-swap (the repository's SQLite store does).
 * No message body is persisted, and ready codes are removed on consumption.
 */
export class VerificationService {
  constructor(private readonly provider: VerificationMailboxProvider,
    private readonly store: ApplicationStateStore<VerificationState>,
    private readonly now: () => number = Date.now) {}

  private async mutate<T>(change: (state: VerificationState) => { state: VerificationState; value: T }): Promise<T> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = await this.store.read(STATE_KEY);
      const initial: VerificationState = current?.state ?? { requests: [], processedEventIds: [] };
      const { state, value } = change(structuredClone(initial));
      if (await this.store.compareAndSwap(STATE_KEY, current?.version, state) !== undefined) return value;
    }
    throw new Error("Verification state changed concurrently; retry later");
  }

  async register(request: VerificationRequest): Promise<VerificationRecord> {
    validRequest(request);
    return this.mutate((state) => {
      const existing = state.requests.find((entry) => entry.id === request.id);
      if (existing) {
        if (JSON.stringify({ ...existing, status: undefined, messageId: undefined, code: undefined })
          !== JSON.stringify({ ...request, status: undefined, messageId: undefined, code: undefined })) {
          throw new Error("Verification request ID already belongs to different data");
        }
        return { state, value: existing };
      }
      if (state.requests.length >= MAX_REQUESTS) throw new Error("Verification request capacity reached");
      const competing = state.requests.some((entry) => entry.status === "pending"
        && keyOf(entry) === keyOf(request)
        && requireDate(entry.expiresAt) > requireDate(request.requestedAt)
        && (!entry.correlationTag || !request.correlationTag
          || entry.correlationTag === request.correlationTag));
      if (competing) throw new Error("Ambiguous concurrent verification request; human review required");
      const record: VerificationRecord = { ...request, status: "pending" };
      state.requests.push(record);
      return { state, value: record };
    });
  }

  /** Handles both missed notifications and duplicate notifications by polling actual messages. */
  async reconcile(now: string, eventId?: string): Promise<Array<{ requestId: string; status: VerificationRecord["status"] }>> {
    const nowMs = requireDate(now);
    if (eventId !== undefined && !eventId.trim()) throw new Error("Invalid mailbox event ID");
    const snapshot = await this.store.read(STATE_KEY);
    const pending = snapshot?.state.requests.filter((entry) => entry.status === "pending"
      && requireDate(entry.expiresAt) >= nowMs) ?? [];
    const earliest = pending.reduce((value, entry) => Math.min(value, requireDate(entry.requestedAt)), nowMs);
    const messages = pending.length ? await this.provider.listSince(new Date(earliest).toISOString()) : [];
    return this.mutate((state) => {
      if (eventId && state.processedEventIds.includes(eventId)) return { state, value: [] };
      const results: Array<{ requestId: string; status: VerificationRecord["status"] }> = [];
      const used = new Set(state.requests.filter((entry) => entry.messageId).map((entry) => entry.messageId!));
      for (const entry of state.requests) {
        if ((entry.status === "pending" || entry.status === "ready")
          && requireDate(entry.expiresAt) < nowMs) {
          entry.status = "expired";
          delete entry.code;
          results.push({ requestId: entry.id, status: entry.status });
          continue;
        }
        if (entry.status !== "pending") continue;
        try {
          const selected = selectEmailCode(messages.filter((message) => !entry.correlationTag
            || includesTag(message, entry.correlationTag)), {
            accountEmail: entry.accountEmail, company: entry.company, portalHost: entry.portalHost,
            requestedAt: entry.requestedAt, now,
            allowedSenderDomains: entry.allowedSenderDomains,
            maximumMessageAgeSeconds: Math.min(900, Math.ceil((requireDate(entry.expiresAt)
              - requireDate(entry.requestedAt)) / 1000)), consumedMessageIds: used,
          });
          if (!selected) continue;
          entry.status = "ready";
          entry.messageId = selected.messageId;
          entry.code = selected.code;
          used.add(selected.messageId);
          results.push({ requestId: entry.id, status: entry.status });
        } catch (error) {
          if (!(error instanceof Error) || !/Multiple/.test(error.message)) throw error;
          entry.status = "ambiguous";
          results.push({ requestId: entry.id, status: entry.status });
        }
      }
      if (eventId) state.processedEventIds.push(eventId);
      if (state.processedEventIds.length > 1000) state.processedEventIds.splice(0,
        state.processedEventIds.length - 1000);
      return { state, value: results };
    });
  }

  /** Claims a code once for its owning workflow. Do not log the returned value. */
  async consume(requestId: string, tenantId: string, applicationId: string): Promise<string | undefined> {
    return this.mutate((state) => {
      const record = state.requests.find((entry) => entry.id === requestId);
      if (!record || record.tenantId !== tenantId || record.applicationId !== applicationId)
        throw new Error("Verification request is unavailable");
      if (record.status === "ready" && requireDate(record.expiresAt) < this.now()) {
        record.status = "expired";
        delete record.code;
      }
      const code = record.status === "ready" ? record.code : undefined;
      if (code) {
        record.status = "consumed";
        delete record.code;
      }
      return { state, value: code };
    });
  }

  /** Read before form entry; acknowledge only after the browser confirms verification. */
  async readyCode(requestId: string, tenantId: string, applicationId: string): Promise<string | undefined> {
    const record = (await this.store.read(STATE_KEY))?.state.requests.find((entry) => entry.id === requestId);
    if (!record || record.tenantId !== tenantId || record.applicationId !== applicationId)
      throw new Error("Verification request is unavailable");
    return record.status === "ready" && requireDate(record.expiresAt) >= this.now()
      ? record.code : undefined;
  }

  async status(requestId: string, tenantId: string, applicationId: string): Promise<VerificationRecord> {
    const record = (await this.store.read(STATE_KEY))?.state.requests.find((entry) => entry.id === requestId);
    if (!record || record.tenantId !== tenantId || record.applicationId !== applicationId)
      throw new Error("Verification request is unavailable");
    const { code: _code, ...safe } = record;
    return safe;
  }
}

/** Deterministic local provider. No network call or production credential. */
export class FakeVerificationMailbox implements VerificationMailboxProvider {
  private readonly messages: MailboxMessage[] = [];

  deliver(message: MailboxMessage): void {
    if (this.messages.some((entry) => entry.id === message.id)) return;
    this.messages.push(structuredClone(message));
  }

  async listSince(isoTime: string): Promise<MailboxMessage[]> {
    const since = requireDate(isoTime);
    return this.messages.filter((entry) => requireDate(entry.receivedAt) >= since)
      .map((entry) => structuredClone(entry));
  }
}

/** Fake mailbox whose messages survive a demo worker process restart. */
export class StoredFakeVerificationMailbox implements VerificationMailboxProvider {
  private static readonly KEY = "fake-mailbox-v1";

  constructor(private readonly store: ApplicationStateStore<{ messages: MailboxMessage[] }>) {}

  async deliver(message: MailboxMessage): Promise<void> {
    if (!message.id || !Number.isFinite(Date.parse(message.receivedAt)))
      throw new Error("Invalid fake mailbox message");
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = await this.store.read(StoredFakeVerificationMailbox.KEY);
      const messages = current?.state.messages ?? [];
      if (messages.some((entry) => entry.id === message.id)) return;
      if (messages.length >= 500) throw new Error("Fake mailbox capacity reached");
      if (await this.store.compareAndSwap(StoredFakeVerificationMailbox.KEY, current?.version,
        { messages: [...messages, structuredClone(message)] }) !== undefined) return;
    }
    throw new Error("Fake mailbox changed concurrently; retry later");
  }

  async listSince(isoTime: string): Promise<MailboxMessage[]> {
    const since = requireDate(isoTime);
    return ((await this.store.read(StoredFakeVerificationMailbox.KEY))?.state.messages ?? [])
      .filter((entry) => requireDate(entry.receivedAt) >= since)
      .map((entry) => structuredClone(entry));
  }
}

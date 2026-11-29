import { createHash } from "node:crypto";
import type { ApplicationStateStore } from "../storage/contracts.js";
import type { MailboxMessage } from "./email-code.js";

/** Gmail notifications contain a history cursor, never the message or verification code. */
export interface GmailWatchTransport {
  connected(): Promise<boolean>;
  watch(topicName: string): Promise<{ historyId: string; expiration: string }>;
  history(startHistoryId: string, pageToken?: string): Promise<{
    historyId: string; messageIds: string[]; nextPageToken?: string;
  }>;
  recent(pageToken?: string): Promise<{ messageIds: string[]; nextPageToken?: string }>;
  message(id: string): Promise<MailboxMessage>;
}

export interface PubSubIdentityVerifier {
  /** Implementations must verify the Google signature, expiration, issuer and audience. */
  verify(jwt: string, audience: string): Promise<{
    email: string; email_verified: boolean; aud: string;
  }>;
}

export interface GmailWatchState {
  historyId?: string;
  expiration?: string;
  pendingMessageIds: string[];
  deliveredMessageIds: string[];
  processedNotificationIds: string[];
  lastResync?: string;
}

export interface GmailWatchOptions {
  tenantId: string;
  mailboxEmail: string;
  topicName: string;
  subscription: string;
  callbackAudience: string;
  pushServiceAccountEmail: string;
  /** Keep this small. Exceeding the bound leaves the cursor unchanged for manual review. */
  maximumHistoryPages?: number;
  maximumRecentPages?: number;
  maximumMessagesPerSync?: number;
  renewBeforeMs?: number;
}

export type GmailWatchReadiness = "needs_oauth" | "needs_watch" | "ready" | "renewal_due";
export class GmailWatchSetupRequired extends Error {
  constructor() { super("Connect the read-only Gmail account and configure its Pub/Sub topic before enabling watch"); }
}
export class GmailHistoryExpired extends Error {
  constructor() { super("Gmail history cursor expired; bounded recent-message reconciliation is required"); }
}

const EMPTY: GmailWatchState = { pendingMessageIds: [], deliveredMessageIds: [], processedNotificationIds: [] };
const MAX_RETAINED_IDS = 1000;

function validHistoryId(value: string): boolean { return /^[1-9][0-9]*$/.test(value); }
function parsedExpiration(value: string): number {
  const time = Number(value);
  if (!Number.isSafeInteger(time) || time <= 0) throw new Error("Invalid Gmail watch expiration");
  return time;
}
function isHistoryExpired(error: unknown): boolean {
  return error instanceof GmailHistoryExpired
    || (error instanceof Error && /Gmail history HTTP 404/.test(error.message));
}
function unique(ids: string[]): string[] {
  return [...new Set(ids.filter((id) => /^[A-Za-z0-9_-]{1,160}$/.test(id)))];
}

/**
 * Durable watch cursor and message outbox. The store must encrypt state and provide
 * cross-process CAS. The sink must deduplicate the stable `gmail-message:<id>` event.
 * No message body or one-time code is written to the watch state.
 */
export class GmailWatchCoordinator {
  private readonly maximumHistoryPages: number;
  private readonly maximumRecentPages: number;
  private readonly maximumMessagesPerSync: number;
  private readonly renewBeforeMs: number;
  private readonly stateKey: string;
  private readonly deliveryScope: string;

  constructor(private readonly options: GmailWatchOptions,
    private readonly transport: GmailWatchTransport,
    private readonly verifier: PubSubIdentityVerifier,
    private readonly store: ApplicationStateStore<GmailWatchState>,
    private readonly deliver: (message: MailboxMessage, eventId: string) => Promise<void>,
    private readonly now: () => number = Date.now) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(options.tenantId)
      || !/^\S+@\S+\.\S+$/.test(options.mailboxEmail)
      || !/^projects\/[a-zA-Z0-9_-]+\/topics\/[a-zA-Z0-9_-]+$/.test(options.topicName)
      || !/^projects\/[a-zA-Z0-9_-]+\/subscriptions\/[a-zA-Z0-9_-]+$/.test(options.subscription)
      || !options.callbackAudience.startsWith("https://")
      || !/^\S+@\S+\.\S+$/.test(options.pushServiceAccountEmail)) {
      throw new Error("Invalid Gmail watch configuration");
    }
    this.maximumHistoryPages = options.maximumHistoryPages ?? 10;
    this.maximumRecentPages = options.maximumRecentPages ?? 3;
    this.maximumMessagesPerSync = options.maximumMessagesPerSync ?? 100;
    this.renewBeforeMs = options.renewBeforeMs ?? 24 * 60 * 60_000;
    this.stateKey = `gmail-watch-v1:${options.tenantId}:${options.mailboxEmail.toLowerCase()}`;
    this.deliveryScope = createHash("sha256")
      .update(`${options.tenantId}\0${options.mailboxEmail.toLowerCase()}`).digest("hex").slice(0, 24);
    if (![this.maximumHistoryPages, this.maximumRecentPages, this.maximumMessagesPerSync,
      this.renewBeforeMs].every((value) => Number.isSafeInteger(value) && value > 0)) {
      throw new Error("Invalid Gmail watch bounds");
    }
  }

  private async state(): Promise<{ version?: number; value: GmailWatchState }> {
    const saved = await this.store.read(this.stateKey);
    return { ...(saved ? { version: saved.version } : {}), value: saved?.state ?? structuredClone(EMPTY) };
  }

  private async mutate(change: (value: GmailWatchState) => GmailWatchState): Promise<GmailWatchState> {
    for (let retry = 0; retry < 20; retry++) {
      const saved = await this.state();
      const next = change(structuredClone(saved.value));
      if (await this.store.compareAndSwap(this.stateKey, saved.version, next) !== undefined) return next;
    }
    throw new Error("Gmail watch state changed concurrently; retry later");
  }

  async readiness(): Promise<GmailWatchReadiness> {
    if (!await this.transport.connected()) return "needs_oauth";
    const state = (await this.state()).value;
    if (!state.historyId || !state.expiration) return "needs_watch";
    return parsedExpiration(state.expiration) <= this.now() + this.renewBeforeMs
      ? "renewal_due" : "ready";
  }

  /** Renew daily in production. Preserve the old cursor so renewal cannot skip changes. */
  async ensureWatch(): Promise<GmailWatchState> {
    if (!await this.transport.connected()) throw new GmailWatchSetupRequired();
    const current = (await this.state()).value;
    if (current.historyId && current.expiration
      && parsedExpiration(current.expiration) > this.now() + this.renewBeforeMs) return current;
    const watch = await this.transport.watch(this.options.topicName);
    if (!validHistoryId(watch.historyId) || parsedExpiration(watch.expiration) <= this.now()) {
      throw new Error("Gmail returned an invalid watch cursor or expiration");
    }
    return this.mutate((state) => ({ ...state, historyId: state.historyId ?? watch.historyId,
      expiration: watch.expiration }));
  }

  /** Periodic invocation also recovers missed Pub/Sub notifications. */
  async reconcile(): Promise<{ queued: number; delivered: number; fullResync: boolean }> {
    const firstConnection = !(await this.state()).value.historyId;
    await this.ensureWatch();
    const before = (await this.state()).value;
    let messageIds: string[] = [];
    let nextCursor = before.historyId!;
    let fullResync = false;
    try {
      if (firstConnection) throw new GmailHistoryExpired();
      let pageToken: string | undefined;
      for (let page = 0; page < this.maximumHistoryPages; page++) {
        const result = await this.transport.history(before.historyId!, pageToken);
        if (!validHistoryId(result.historyId)) throw new Error("Gmail returned an invalid history ID");
        messageIds.push(...result.messageIds);
        if (messageIds.length > this.maximumMessagesPerSync) throw new Error("Gmail history exceeds configured reconciliation limit");
        if (!result.nextPageToken) { nextCursor = result.historyId; pageToken = undefined; break; }
        pageToken = result.nextPageToken;
        if (page === this.maximumHistoryPages - 1) throw new Error("Gmail history page limit reached; cursor unchanged");
      }
    } catch (error) {
      if (!isHistoryExpired(error)) throw error;
      fullResync = true;
      // Start the new watch first, then scan recent messages. A later history
      // call from the new cursor catches changes during the bounded scan.
      const watch = await this.transport.watch(this.options.topicName);
      if (!validHistoryId(watch.historyId) || parsedExpiration(watch.expiration) <= this.now()) {
        throw new Error("Gmail recovery watch is invalid");
      }
      const recent: string[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < this.maximumRecentPages; page++) {
        const result = await this.transport.recent(pageToken);
        recent.push(...result.messageIds);
        if (recent.length > this.maximumMessagesPerSync) throw new Error("Gmail recent messages exceed reconciliation limit");
        if (!result.nextPageToken) { pageToken = undefined; break; }
        pageToken = result.nextPageToken;
        if (page === this.maximumRecentPages - 1) throw new Error("Gmail recent page limit reached; cursor unchanged");
      }
      messageIds = recent;
      nextCursor = watch.historyId;
      await this.mutate((state) => ({ ...state, expiration: watch.expiration }));
    }
    const candidates = unique(messageIds);
    const queued = candidates.filter((id) => !before.deliveredMessageIds.includes(id)
      && !before.pendingMessageIds.includes(id)).length;
    await this.mutate((state) => {
      const pendingMessageIds = unique([...state.pendingMessageIds,
        ...candidates.filter((id) => !state.deliveredMessageIds.includes(id))]);
      if (pendingMessageIds.length > this.maximumMessagesPerSync) {
        throw new Error("Gmail pending message outbox exceeds configured limit; cursor unchanged");
      }
      return { ...state,
        historyId: state.historyId && BigInt(state.historyId) > BigInt(nextCursor)
          ? state.historyId : nextCursor,
        ...(fullResync ? { lastResync: new Date(this.now()).toISOString() } : {}),
        pendingMessageIds };
    });
    const delivered = await this.deliverPending();
    return { queued, delivered, fullResync };
  }

  private async deliverPending(): Promise<number> {
    let count = 0;
    for (const id of (await this.state()).value.pendingMessageIds) {
      const message = await this.transport.message(id);
      if (message.id !== id) throw new Error("Gmail message identity changed");
      await this.deliver(message, `gmail-message:${this.deliveryScope}:${id}`);
      await this.mutate((state) => ({ ...state,
        pendingMessageIds: state.pendingMessageIds.filter((value) => value !== id),
        deliveredMessageIds: unique([...state.deliveredMessageIds, id]).slice(-MAX_RETAINED_IDS) }));
      count++;
    }
    return count;
  }

  /** Authenticated Pub/Sub push. The notification only triggers history reconciliation. */
  async receivePush(authorization: string | undefined, body: unknown): Promise<{
    duplicate: boolean; delivered: number;
  }> {
    if (!authorization?.startsWith("Bearer ") || authorization.length > 10_000)
      throw new Error("Authenticated Pub/Sub bearer token is required");
    const claims = await this.verifier.verify(authorization.slice(7), this.options.callbackAudience);
    if (claims.aud !== this.options.callbackAudience || !claims.email_verified
      || claims.email.toLowerCase() !== this.options.pushServiceAccountEmail.toLowerCase()) {
      throw new Error("Pub/Sub push identity is invalid");
    }
    if (!body || typeof body !== "object") throw new Error("Invalid Pub/Sub envelope");
    const envelope = body as { subscription?: unknown; message?: { messageId?: unknown; data?: unknown } };
    if (envelope.subscription !== this.options.subscription
      || typeof envelope.message?.messageId !== "string"
      || !/^[A-Za-z0-9_-]{1,160}$/.test(envelope.message.messageId)
      || typeof envelope.message.data !== "string" || envelope.message.data.length > 4096) {
      throw new Error("Invalid Pub/Sub envelope");
    }
    let notification: { emailAddress?: unknown; historyId?: unknown };
    try { notification = JSON.parse(Buffer.from(envelope.message.data, "base64url").toString("utf8")) as typeof notification; }
    catch { throw new Error("Invalid Gmail push data"); }
    if (notification.emailAddress?.toString().toLowerCase() !== this.options.mailboxEmail.toLowerCase()
      || typeof notification.historyId !== "string" || !validHistoryId(notification.historyId)) {
      throw new Error("Gmail push belongs to another mailbox or has invalid history");
    }
    const eventId = envelope.message.messageId;
    if ((await this.state()).value.processedNotificationIds.includes(eventId)) return { duplicate: true, delivered: 0 };
    const result = await this.reconcile();
    await this.mutate((state) => ({ ...state,
      processedNotificationIds: unique([...state.processedNotificationIds, eventId]).slice(-MAX_RETAINED_IDS) }));
    return { duplicate: false, delivered: result.delivered };
  }
}

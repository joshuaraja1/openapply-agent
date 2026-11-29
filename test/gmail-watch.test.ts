import { describe, expect, it } from "vitest";
import { MemoryApplicationStateStore } from "../src/storage/contracts.js";
import type { MailboxMessage } from "../src/auth/email-code.js";
import { GmailWatchCoordinator, GmailWatchSetupRequired,
  type GmailWatchOptions, type GmailWatchState, type GmailWatchTransport,
  type PubSubIdentityVerifier } from "../src/auth/gmail-watch.js";
import { GmailRestWatchTransport } from "../src/auth/gmail-watch-transport.js";

const time = Date.parse("2026-11-29T12:00:00.000Z");
const options: GmailWatchOptions = {
  tenantId: "fictional-tenant",
  mailboxEmail: "avery@example.test", topicName: "projects/demo/topics/gmail",
  subscription: "projects/demo/subscriptions/gmail-push",
  callbackAudience: "https://example.test/gmail-push",
  pushServiceAccountEmail: "pubsub-push@example.iam.gserviceaccount.com",
  renewBeforeMs: 24 * 60 * 60_000,
};
const stateKey = "gmail-watch-v1:fictional-tenant:avery@example.test";
const message: MailboxMessage = { id: "msg-1", receivedAt: new Date(time).toISOString(),
  from: "careers@fictional.example", to: ["avery@example.test"],
  subject: "Verification", bodyText: "Security code 123456" };

class FakeTransport implements GmailWatchTransport {
  available = true;
  watchCalls = 0;
  watchCursor = "100";
  watchExpiration = String(time + 6 * 24 * 60 * 60_000);
  historyError = false;
  historyCursor = "105";
  historyIds: string[] = [];
  recentIds: string[] = [];
  seenStartHistory: string[] = [];
  messages = new Map<string, MailboxMessage>([[message.id, message]]);
  async connected() { return this.available; }
  async watch() { this.watchCalls++; return { historyId: this.watchCursor, expiration: this.watchExpiration }; }
  async history(startHistoryId: string) {
    this.seenStartHistory.push(startHistoryId);
    if (this.historyError) throw new Error("Gmail history HTTP 404");
    return { historyId: this.historyCursor, messageIds: [...this.historyIds] };
  }
  async recent() { return { messageIds: [...this.recentIds] }; }
  async message(id: string) {
    const found = this.messages.get(id);
    if (!found) throw new Error("Fake message missing");
    return found;
  }
}

function setup(settings: GmailWatchOptions = options) {
  const transport = new FakeTransport();
  const store = new MemoryApplicationStateStore<GmailWatchState>();
  const delivered: Array<{ message: MailboxMessage; eventId: string }> = [];
  const verifier: PubSubIdentityVerifier = { async verify(jwt, audience) {
    if (jwt !== "valid-token") throw new Error("Invalid token signature");
    return { email: options.pushServiceAccountEmail, email_verified: true, aud: audience };
  } };
  const coordinator = new GmailWatchCoordinator(settings, transport, verifier, store,
    async (mail, eventId) => { delivered.push({ message: mail, eventId }); }, () => time);
  return { coordinator, transport, store, delivered };
}

function push(messageId = "push-1", email = options.mailboxEmail) {
  return { subscription: options.subscription, message: { messageId,
    data: Buffer.from(JSON.stringify({ emailAddress: email, historyId: "107" })).toString("base64url") } };
}

describe("Gmail OAuth watch lifecycle and recovery", () => {
  it("reports missing OAuth credentials as setup work rather than fake success", async () => {
    const { coordinator, transport } = setup();
    transport.available = false;
    expect(await coordinator.readiness()).toBe("needs_oauth");
    await expect(coordinator.reconcile()).rejects.toBeInstanceOf(GmailWatchSetupRequired);
    expect(await new GmailRestWatchTransport(undefined).connected()).toBe(false);
  });

  it("keeps watch state separate for two tenants sharing a state store", async () => {
    const transport = new FakeTransport();
    const store = new MemoryApplicationStateStore<GmailWatchState>();
    const verifier: PubSubIdentityVerifier = { async verify(_jwt, audience) {
      return { email: options.pushServiceAccountEmail, email_verified: true, aud: audience };
    } };
    const first = new GmailWatchCoordinator(options, transport, verifier, store, async () => {}, () => time);
    const second = new GmailWatchCoordinator({ ...options, tenantId: "other-tenant" },
      transport, verifier, store, async () => {}, () => time);
    await first.ensureWatch();
    expect(await first.readiness()).toBe("ready");
    expect(await second.readiness()).toBe("needs_watch");
  });

  it("scopes sink deduplication IDs across tenants and mailboxes", async () => {
    const seen = new Set<string>();
    let delivered = 0;
    const sink = async (_mail: MailboxMessage, eventId: string) => {
      if (!seen.has(eventId)) { seen.add(eventId); delivered++; }
    };
    const verifier: PubSubIdentityVerifier = { async verify(_jwt, audience) {
      return { email: options.pushServiceAccountEmail, email_verified: true, aud: audience };
    } };
    const firstTransport = new FakeTransport(); firstTransport.recentIds = ["msg-1"];
    const secondTransport = new FakeTransport(); secondTransport.recentIds = ["msg-1"];
    secondTransport.messages.set("msg-1", { ...message, to: ["other@example.test"] });
    const store = new MemoryApplicationStateStore<GmailWatchState>();
    const first = new GmailWatchCoordinator(options, firstTransport, verifier, store, sink, () => time);
    const second = new GmailWatchCoordinator({ ...options, tenantId: "other-tenant",
      mailboxEmail: "other@example.test" }, secondTransport, verifier, store, sink, () => time);
    expect((await first.reconcile()).delivered).toBe(1);
    expect((await second.reconcile()).delivered).toBe(1);
    expect(delivered).toBe(2);
    expect(seen.size).toBe(2);
  });

  it("renews before expiry without replacing the old history cursor", async () => {
    const { coordinator, transport, store } = setup();
    await store.compareAndSwap(stateKey, undefined, {
      historyId: "90", expiration: String(time + 30 * 60_000),
      pendingMessageIds: [], deliveredMessageIds: [], processedNotificationIds: [],
    });
    transport.watchCursor = "120";
    transport.historyIds = ["msg-1"];
    expect(await coordinator.readiness()).toBe("renewal_due");
    expect((await coordinator.reconcile()).delivered).toBe(1);
    expect(transport.watchCalls).toBe(1);
    expect(transport.seenStartHistory).toEqual(["90"]);
    expect((await store.read(stateKey))?.state.historyId).toBe("105");
  });

  it("full-syncs a bounded recent window after a 404 and deduplicates message IDs", async () => {
    const { coordinator, transport, store, delivered } = setup();
    await store.compareAndSwap(stateKey, undefined, {
      historyId: "90", expiration: String(time + 5 * 24 * 60 * 60_000),
      pendingMessageIds: [], deliveredMessageIds: [], processedNotificationIds: [],
    });
    transport.historyError = true;
    transport.watchCursor = "125";
    transport.recentIds = ["msg-1", "msg-1"];
    expect(await coordinator.reconcile()).toEqual({ queued: 1, delivered: 1, fullResync: true });
    expect(delivered.map((item) => item.eventId)).toEqual([
      expect.stringMatching(/^gmail-message:[a-f0-9]{24}:msg-1$/)]);
    expect((await store.read(stateKey))?.state.historyId).toBe("125");
    expect((await coordinator.reconcile()).delivered).toBe(0);
  });

  it("rejects unauthenticated, wrong-account, and duplicate push notifications", async () => {
    const { coordinator, transport, delivered } = setup();
    transport.recentIds = ["msg-1"];
    await expect(coordinator.receivePush(undefined, push())).rejects.toThrow("bearer");
    await expect(coordinator.receivePush("Bearer invalid", push())).rejects.toThrow("signature");
    await expect(coordinator.receivePush("Bearer valid-token", push("p1", "other@example.test")))
      .rejects.toThrow("another mailbox");
    await expect(coordinator.receivePush("Bearer valid-token", {
      ...push(), subscription: "projects/demo/subscriptions/other",
    })).rejects.toThrow("envelope");
    expect(await coordinator.receivePush("Bearer valid-token", push())).toEqual({ duplicate: false, delivered: 1 });
    expect(await coordinator.receivePush("Bearer valid-token", push())).toEqual({ duplicate: true, delivered: 0 });
    expect(delivered).toHaveLength(1);
  });

  it("leaves the cursor unchanged when a bounded resync cannot finish", async () => {
    const { coordinator, transport, store } = setup({ ...options, maximumMessagesPerSync: 1 });
    await store.compareAndSwap(stateKey, undefined, {
      historyId: "90", expiration: String(time + 5 * 24 * 60 * 60_000),
      pendingMessageIds: [], deliveredMessageIds: [], processedNotificationIds: [],
    });
    transport.historyError = true;
    transport.recentIds = ["msg-1", "msg-2"];
    await expect(coordinator.reconcile()).rejects.toThrow("reconciliation limit");
    expect((await store.read(stateKey))?.state.historyId).toBe("90");
  });

  it("uses pinned Gmail REST routes and returns only a parsed message", async () => {
    const requests: Array<{ url: URL; method: string }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      requests.push({ url, method: init?.method ?? "GET" });
      expect(url.hostname).toBe("gmail.googleapis.com");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fake-token");
      let body: unknown;
      if (url.pathname.endsWith("/watch")) body = { historyId: "100", expiration: String(time + 60_000) };
      else if (url.pathname.endsWith("/history")) body = {
        historyId: "101", history: [{ messagesAdded: [{ message: { id: "msg-1" } }] }],
      };
      else if (url.pathname.endsWith("/messages")) body = { messages: [{ id: "msg-1" }] };
      else body = { id: "msg-1", internalDate: String(time), payload: {
        headers: [{ name: "From", value: "careers@fictional.example" },
          { name: "To", value: "avery@example.test" },
          { name: "Subject", value: "Verification" }],
        mimeType: "text/plain", body: { data: Buffer.from("Security code 123456").toString("base64url") },
      } };
      return Response.json(body);
    };
    const transport = new GmailRestWatchTransport(async () => "fake-token", fetcher);
    expect(await transport.connected()).toBe(true);
    expect((await transport.watch(options.topicName)).historyId).toBe("100");
    expect((await transport.history("100")).messageIds).toEqual(["msg-1"]);
    expect((await transport.recent()).messageIds).toEqual(["msg-1"]);
    expect((await transport.message("msg-1")).bodyText).toBe("Security code 123456");
    expect(requests.map((item) => item.method)).toEqual(["POST", "GET", "GET", "GET"]);
  });

  it("retains a pending message ID if delivery fails, then replays the same event ID", async () => {
    const transport = new FakeTransport();
    transport.recentIds = ["msg-1"];
    const store = new MemoryApplicationStateStore<GmailWatchState>();
    const verifier: PubSubIdentityVerifier = { async verify(_jwt, audience) {
      return { email: options.pushServiceAccountEmail, email_verified: true, aud: audience };
    } };
    let fail = true;
    const events: string[] = [];
    const coordinator = new GmailWatchCoordinator(options, transport, verifier, store,
      async (_mail, eventId) => {
        events.push(eventId);
        if (fail) throw new Error("Sink unavailable");
      }, () => time);
    await expect(coordinator.reconcile()).rejects.toThrow("Sink unavailable");
    expect((await store.read(stateKey))?.state.pendingMessageIds).toEqual(["msg-1"]);
    fail = false;
    expect((await coordinator.reconcile()).delivered).toBe(1);
    expect(events[0]).toMatch(/^gmail-message:[a-f0-9]{24}:msg-1$/);
    expect(events[1]).toBe(events[0]);
    expect((await store.read(stateKey))?.state.pendingMessageIds).toEqual([]);
  });
});

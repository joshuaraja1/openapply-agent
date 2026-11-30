import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";
import { createAwsSiteBrowserRelay } from "../src/hosted/aws-site-browser-relay.js";
import type { SiteConnectIntent } from "../src/cloud/aws-site-connect-intent.js";
import { expect, it, vi } from "vitest";
import { createPrivateSiteBrowserClient, createPrivateSiteBrowserServer }
  from "../src/cloud/private-site-browser-relay.js";

it.runIf(process.env.OPENAPPLY_BROWSER_E2E === "1")(
  "delivers a frame and input through mutual TLS and rejects changed peer pins", async () => {
    const root = await mkdtemp(join(tmpdir(), "openapply-private-relay-"));
    try {
      async function certificate(name: string) {
        const key = join(root, name + ".key");
        const cert = join(root, name + ".crt");
        execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
          "-subj", "/CN=" + name, "-keyout", key, "-out", cert], { stdio: "ignore" });
        const pem = await readFile(cert);
        return { key: await readFile(key), cert: pem, fingerprint: new X509Certificate(pem).fingerprint256 };
      }
      const [task, broker] = await Promise.all([certificate("browser.example.test"), certificate("broker.example.test")]);
      const issuer = "https://issuer.example.test/";
      const appOrigin = "https://openapply.example.test";
      const scope = { candidateId: candidateIdForSubject(issuer, "owner"),
        handoffId: "00000000-0000-4000-8000-000000000002",
        ownerTaskArn: "arn:aws:ecs:us-east-1:123456789012:task/fixture/abc123", siteHost: "jobs.example.test" };
      const frame = Buffer.from([255, 216, 255, 217]);
      const owner = { screen: vi.fn(async () => frame), input: vi.fn(async () => {}) };
      const server = createPrivateSiteBrowserServer({ tls: { ...task, ca: broker.cert },
        brokerFingerprint: broker.fingerprint, owner });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        let pinned = task.fingerprint;
        const options = { tls: { ...broker, ca: task.cert }, serverName: "browser.example.test",
          port: (server.address() as AddressInfo).port,
          resolvePeer: async () => ({ address: "127.0.0.1", fingerprint: pinned }),
        };
        const client = createPrivateSiteBrowserClient(options);
        await expect(client.screen(scope)).resolves.toEqual(frame);
        await client.input(scope, { kind: "text", text: "Fictional unsaved text" });
        expect(owner.input).toHaveBeenCalledWith(scope, { kind: "text", text: "Fictional unsaved text" });
        pinned = broker.fingerprint;
        await expect(client.screen(scope)).rejects.toThrow("Browser certificate changed");
        pinned = task.fingerprint;
        await expect(createPrivateSiteBrowserClient({ ...options, tls: { ca: task.cert } })
          .screen(scope)).rejects.toThrow();
        const now = Math.floor(Date.now() / 1000);
        let intent: SiteConnectIntent = { ...scope, pk: `CANDIDATE#${scope.candidateId}`,
          sk: `CONNECT#${scope.handoffId}`, state: "pending", createdAtEpoch: now, expiresAtEpoch: now + 600,
          ttlEpoch: now + 86400, ownerRelayFingerprint: task.fingerprint };
        const handle = createAwsSiteBrowserRelay({ appOrigin, issuer, ...options,
          verifySubject: async () => "owner", assertCandidateActive: async () => {},
          intents: { read: async () => intent },
          tasks: { relayAddress: async requested => {
            expect(requested).toEqual(scope);
            return "127.0.0.1";
          } },
        });
        const screen = () => handle(new Request(appOrigin + "/api/site-browser/" + scope.handoffId,
          { headers: { origin: appOrigin, authorization: "Bearer a.b.c" } }));
        const result = await screen();
        expect(result.status).toBe(200);
        expect(Buffer.from(await result.arrayBuffer())).toEqual(frame);
        intent = { ...intent, ownerRelayFingerprint: broker.fingerprint };
        expect((await screen()).status).toBe(503);
        expect(owner.screen).toHaveBeenCalledTimes(2);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 15000);

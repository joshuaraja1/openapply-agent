import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateIdForSubject } from "../src/cloud/hosted-run-creator.js";
import { createAwsSiteBrowserRelay } from "../src/hosted/aws-site-browser-relay.js";
import type { SiteConnectIntent } from "../src/cloud/aws-site-connect-intent.js";
import { expect, it, vi } from "vitest";
import { registerSiteBrowserTask } from "../src/cloud/site-browser-bootstrap.js";
import { generateSiteBrowserCertificate, inspectSiteBrowserCertificate, siteBrowserServerName }
  from "../src/cloud/site-browser-certificate.js";
import { createPrivateSiteBrowserClient, createPrivateSiteBrowserServer }
  from "../src/cloud/private-site-browser-relay.js";
import { siteCaptureMessage } from "../src/cloud/site-capture-attestation.js";
import type { HostedHandoffState } from "../src/cloud/hosted-handoff-state.js";
import { encodeHostedSiteSession } from "../src/cloud/hosted-site-session.js";

it("releases a hosted checkpoint only to its registered replacement and rechecks its digest", async () => {
  const candidateId = "00000000-0000-4000-8000-000000000001";
  const handoffId = "00000000-0000-4000-8000-000000000002";
  const artifactId = "00000000-0000-4000-8000-000000000003";
  const sourceHandoffId = "00000000-0000-4000-8000-000000000004";
  const sourceRunId = "00000000-0000-4000-8000-000000000005";
  const clusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/staging";
  const taskArn = clusterArn.replace(":cluster/", ":task/") + "/" + "1".repeat(32);
  const siteHost = "job-boards.greenhouse.io";
  const session = { candidateId, siteHost, artifactId, revision: 1 };
  const job = { provider: "greenhouse", employerId: "greenhouse", requisitionId: "8316689" };
  const formUrl = `https://${siteHost}/greenhouse/jobs/8316689`;
  const resumeSha256 = "a".repeat(64);
  const now = new Date();
  const epoch = Math.floor(now.getTime() / 1000);
  const config = { clusterArn, privateVpceId: "vpce-123abc",
    taskRoleArn: "arn:aws:iam::123456789012:role/openapply-site-browser" };
  const scope = { candidateId, handoffId, siteHost, ownerTaskArn: taskArn };
  const intent = { ...scope, pk: `CANDIDATE#${candidateId}`, sk: `CONNECT#${handoffId}`, state: "pending" as const,
    restoreFrom: { handoffId: sourceHandoffId, artifactId, revision: 1 },
    createdAtEpoch: epoch, expiresAtEpoch: epoch + 600, ttlEpoch: epoch + 86400, ownerRelayFingerprint: "fixture" };
  const requireStoppedReplacement = vi.fn(async () => {});
  const binding = { session, sourceRunId, job, expectedFormUrl: formUrl, resumeSha256 };
  const ports = { intents: { read: async () => intent, bindOwnerTask: vi.fn(), bindOwnerRelayCertificate: vi.fn() },
    tasks: { relayAddress: async () => "10.0.0.1" }, assertCandidateActive: async () => {} };
  let value = "Unsaved edit";
  const hostedRestore = async () => ({ binding, ports: {
    assertPreSubmitRestoreAllowed: async () => {}, clock: () => now,
    tasks: { requireStoppedReplacement }, registry: { requireActive: vi.fn() },
    vault: { readSiteSession: async () => encodeHostedSiteSession({
      version: 1, candidateId, artifactId, siteHost, capturedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 600_000).toISOString(),
      browserState: { cookies: [], origins: [] },
      draft: { sourceTaskArn: taskArn.replace(/1+$/, "2".repeat(32)), sourceHandoffId, runId: sourceRunId,
        job, formUrl, resumeSha256, formManifestHash: "b".repeat(64), textEdits: [{ htmlName: "answer", value }] },
    }, session, now) },
  } });
  function event(kind: string, taskId = "1".repeat(32), checkpointSha256?: string) {
    return { httpMethod: "POST", body: JSON.stringify({ kind, candidateId, handoffId, checkpointSha256 }),
      requestContext: { identity: { vpceId: config.privateVpceId,
        userArn: "arn:aws:sts::123456789012:assumed-role/openapply-site-browser/" + taskId } } };
  }
  expect((await registerSiteBrowserTask(event("restore-hosted-draft"), config, ports, now)).statusCode).toBe(403);
  const trusted = { ...ports, hostedRestore };
  expect((await registerSiteBrowserTask(event("restore-hosted-draft", "3".repeat(32)),
    config, trusted, now)).statusCode).toBe(403);
  const result = await registerSiteBrowserTask(event("restore-hosted-draft"), config, trusted, now);
  expect(result.statusCode).toBe(200);
  expect(JSON.parse(result.body).textEdits).toEqual([{ htmlName: "answer", value }]);
  const digest = createHash("sha256").update(result.body).digest("hex");
  const check = event("assert-hosted-restore", "1".repeat(32), digest);
  expect((await registerSiteBrowserTask(check, config, trusted, now)).statusCode).toBe(204);
  value = "Changed edit";
  expect((await registerSiteBrowserTask(check, config, trusted, now)).statusCode).toBe(403);
  expect(requireStoppedReplacement).toHaveBeenCalledWith(expect.objectContaining({ handoffId: sourceHandoffId }), scope);
});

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
      const [task, broker] = await Promise.all([generateSiteBrowserCertificate(), certificate("broker.example.test")]);
      const issuer = "https://issuer.example.test/";
      const appOrigin = "https://openapply.example.test";
      const scope = { candidateId: candidateIdForSubject(issuer, "owner"),
        handoffId: "00000000-0000-4000-8000-000000000002",
        ownerTaskArn: "arn:aws:ecs:us-east-1:123456789012:task/fixture/" + "1".repeat(32), siteHost: "jobs.example.test" };
      const frame = Buffer.from([255, 216, 255, 217]);
      const captureKeys = generateKeyPairSync("ed25519");
      const capturePublicKey = captureKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
      const captureNonce = "2".repeat(64);
      const draftCheckpoint: HostedHandoffState = {
        version: 1, candidateId: scope.candidateId, runId: "00000000-0000-4000-8000-000000000003",
        job: { provider: "greenhouse", employerId: "acme", requisitionId: "123" },
        formUrl: "https://jobs.example.test/jobs/123", resumeSha256: "a".repeat(64),
        formManifestHash: "b".repeat(64), capturedAt: new Date().toISOString(), blockerCodes: ["user-draft"],
        textEdits: [{ htmlName: "answer", value: "Fictional edit" }], browserState: { cookies: [], origins: [] },
      };
      const message = siteCaptureMessage({ ...scope, taskArn: scope.ownerTaskArn, nonce: captureNonce,
        capturedAt: draftCheckpoint.capturedAt, browserState: draftCheckpoint.browserState });
      const siteCapture = { taskArn: scope.ownerTaskArn, capturedAt: draftCheckpoint.capturedAt,
        browserState: draftCheckpoint.browserState,
        signature: sign(null, message, captureKeys.privateKey).toString("base64url") };
      const owner = { screen: vi.fn(async () => frame), input: vi.fn(async () => {}),
        capture: vi.fn(async () => ({ siteCapture, draftCheckpoint })) };
      const server = createPrivateSiteBrowserServer({ tls: { ...task, ca: broker.cert },
        brokerFingerprint: broker.fingerprint, owner });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        let pinned = task.fingerprint;
        const options = { tls: { ...broker, ca: task.cert }, serverName: siteBrowserServerName,
          port: (server.address() as AddressInfo).port,
          resolvePeer: async () => ({ address: "127.0.0.1", fingerprint: pinned }),
        };
        expect(inspectSiteBrowserCertificate(task.cert).fingerprint256).toBe(task.fingerprint);
        expect(() => inspectSiteBrowserCertificate(broker.cert.toString("utf8"))).toThrow();
        const client = createPrivateSiteBrowserClient(options);
        await expect(client.screen(scope)).resolves.toEqual(frame);
        await client.input(scope, { kind: "text", text: "Fictional unsaved text" });
        expect(owner.input).toHaveBeenCalledWith(scope, { kind: "text", text: "Fictional unsaved text" });
        const expected = { runId: draftCheckpoint.runId, job: draftCheckpoint.job,
          formUrl: draftCheckpoint.formUrl, resumeSha256: draftCheckpoint.resumeSha256,
          publicKey: capturePublicKey, nonce: captureNonce };
        await expect(client.capture(scope, expected)).resolves.toEqual({ siteCapture, draftCheckpoint });
        await expect(client.capture(scope, { ...expected, formUrl: expected.formUrl + "4" }))
          .rejects.toThrow("does not match");
        await expect(client.capture(scope, { ...expected, nonce: "3".repeat(64) }))
          .rejects.toThrow("proof is invalid");
        pinned = broker.fingerprint;
        await expect(client.screen(scope)).rejects.toThrow("Browser certificate changed");
        pinned = task.fingerprint;
        await expect(createPrivateSiteBrowserClient({ ...options, tls: { ca: task.cert } })
          .screen(scope)).rejects.toThrow();
        const now = Math.floor(Date.now() / 1000);
        let intent: SiteConnectIntent = { ...scope, pk: `CANDIDATE#${scope.candidateId}`,
          sk: `CONNECT#${scope.handoffId}`, state: "pending", createdAtEpoch: now, expiresAtEpoch: now + 600,
          ttlEpoch: now + 86400, ownerRelayFingerprint: task.fingerprint, ownerRelayCertificate: task.cert };
        const { ownerTaskArn: _owner, ownerRelayFingerprint: _fingerprint,
          ownerRelayCertificate: _certificate, ...unbound } = intent;
        const taskRoleArn = "arn:aws:iam::123456789012:role/openapply-site-browser";
        const clusterArn = "arn:aws:ecs:us-east-1:123456789012:cluster/fixture";
        const config = { taskRoleArn, clusterArn, privateVpceId: "vpce-123abc" };
        const registration = { httpMethod: "POST", body: JSON.stringify({
          candidateId: scope.candidateId, handoffId: scope.handoffId, certificate: task.cert,
          capturePublicKey, captureNonce,
        }), requestContext: { identity: { userArn:
          "arn:aws:sts::123456789012:assumed-role/openapply-site-browser/" + "1".repeat(32),
        vpceId: config.privateVpceId } } };
        const bindOwnerTask = vi.fn(async () => {});
        const bindOwnerRelayCertificate = vi.fn(async () => {});
        const ports = { intents: { read: async () => unbound, bindOwnerTask, bindOwnerRelayCertificate },
          assertCandidateActive: async () => {},
          tasks: { relayAddress: async (requested: typeof scope) => {
            expect(requested).toEqual(scope);
            return "127.0.0.1";
          } },
        };
        expect((await registerSiteBrowserTask({ ...registration, requestContext: { identity: {
          ...registration.requestContext.identity, vpceId: "vpce-foreign",
        } } }, config, ports)).statusCode).toBe(403);
        expect(bindOwnerTask).not.toHaveBeenCalled();
        expect((await registerSiteBrowserTask(registration, config, ports)).statusCode).toBe(204);
        expect(bindOwnerRelayCertificate).toHaveBeenCalledWith(
          scope.candidateId, scope.handoffId, scope.ownerTaskArn, task.cert, expect.any(Number));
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
        await expect(handle.captureConsentedDraft(scope, expected)).rejects.toThrow("consent is unavailable");
        intent = { ...intent, state: "consented", capturePublicKey, captureNonce };
        await expect(handle.captureConsentedDraft(scope, expected)).resolves.toEqual({ siteCapture, draftCheckpoint });
        expect((await screen()).status).toBe(404);
        intent = { ...intent, state: "pending" };
        intent = { ...intent, ownerRelayFingerprint: broker.fingerprint };
        expect((await screen()).status).toBe(503);
        expect(owner.screen).toHaveBeenCalledTimes(2);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 15000);

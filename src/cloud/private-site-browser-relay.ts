import { createServer, request, type ServerOptions } from "node:https";
import { checkServerIdentity, type ConnectionOptions, type TLSSocket } from "node:tls";
import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { siteBrowserInput, type SiteBrowserInput, type SiteBrowserRelayScope }
  from "../hosted/site-browser-relay-http.js";
import { decodeHostedHandoff, encodeHostedHandoff, type HostedHandoffState } from "./hosted-handoff-state.js";
import { verifySiteCaptureProof, type SiteCaptureProof } from "./site-capture-attestation.js";

const scopeSchema = z.strictObject({ candidateId: z.uuid(), handoffId: z.uuid(),
  ownerTaskArn: z.string().max(256), siteHost: z.string().max(253) });
const commandSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("fixture-draft"), scope: scopeSchema }),
  z.strictObject({ operation: z.literal("capture"), scope: scopeSchema }),
  z.strictObject({ operation: z.literal("screen"), scope: scopeSchema }),
  z.strictObject({ operation: z.literal("input"), scope: scopeSchema, command: siteBrowserInput }),
]);
type RequestCommand = z.infer<typeof commandSchema>;
const maxCommandBytes = 12 * 1024;
const maxFrameBytes = 1024 * 1024;
const maxCaptureBytes = 768 * 1024;
const captureEnvelope = z.strictObject({
  siteCapture: z.strictObject({ taskArn: z.string().max(256), capturedAt: z.string().max(32),
    signature: z.string().length(86), browserState: z.strictObject({
      cookies: z.array(z.unknown()).max(200), origins: z.array(z.unknown()).max(5),
    }) }),
  draftCheckpoint: z.string().max(684_000),
});
type CapturedDraft = { siteCapture: SiteCaptureProof; draftCheckpoint: HostedHandoffState };
const relayPath = "/private/site-browser";
const fingerprintPattern = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

async function readBounded(stream: AsyncIterable<Buffer>, max: number): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > max) throw new Error("Relay message is oversized");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** The trust material is provisioned out-of-band. An IP address or an
 * ECS attachment is never sufficient evidence of a task's TLS identity. */
export function createPrivateSiteBrowserClient(options: {
  tls: Pick<ConnectionOptions, "key" | "cert" | "ca">;
  serverName: string;
  port: number;
  resolvePeer(scope: SiteBrowserRelayScope, purpose: "interactive" | "capture"):
    Promise<{ address: string; fingerprint: string; certificate?: string }>;
}) {
  async function send(command: RequestCommand): Promise<Buffer> {
    const peer = await options.resolvePeer(command.scope, command.operation === "capture" ? "capture" : "interactive");
    if (!isIPv4(peer.address) || !fingerprintPattern.test(peer.fingerprint)) {
      throw new Error("Private browser TLS peer is unavailable");
    }
    const payload = Buffer.from(JSON.stringify(command), "utf8");
    if (payload.byteLength > maxCommandBytes) throw new Error("Relay command is oversized");
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        const outbound = request({ ...options.tls, ...(peer.certificate ? { ca: peer.certificate } : {}),
          hostname: peer.address, port: options.port,
          servername: options.serverName, rejectUnauthorized: true, minVersion: "TLSv1.3", agent: false,
          maxHeaderSize: 8192, method: "POST", path: relayPath, signal: AbortSignal.timeout(6500),
          checkServerIdentity(hostname, cert) {
            return checkServerIdentity(hostname, cert)
              ?? (cert.fingerprint256 === peer.fingerprint ? undefined : new Error("Browser certificate changed"));
          },
          headers: { "content-type": "application/json", "content-length": payload.byteLength },
        }, response => {
          if (command.operation === "input" && response.statusCode === 204) {
            response.resume();
            resolve(Buffer.alloc(0));
          } else if (command.operation === "screen" && response.statusCode === 200
            && response.headers["content-type"] === "image/jpeg") {
            void readBounded(response, maxFrameBytes).then(resolve, reject);
          } else if (command.operation === "fixture-draft" && response.statusCode === 200
            && response.headers["content-type"] === "application/json") {
            void readBounded(response, 8192).then(resolve, reject);
          } else if (command.operation === "capture" && response.statusCode === 200
            && response.headers["content-type"] === "application/json") {
            void readBounded(response, maxCaptureBytes).then(resolve, reject);
          } else {
            response.destroy();
            reject(new Error("Private browser response is unavailable"));
          }
        });
        outbound.on("error", reject);
        outbound.end(payload);
      });
    } finally { payload.fill(0); }
  }
  return {
    async capture(scope: SiteBrowserRelayScope, expected: {
      runId: string; job: HostedHandoffState["job"]; formUrl: string; resumeSha256: string;
      publicKey: string; nonce: string;
    }): Promise<CapturedDraft> {
      const bytes = await send({ operation: "capture", scope });
      try {
        const response = captureEnvelope.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        const { siteCapture } = response;
        verifySiteCaptureProof(siteCapture, { ...scope, taskArn: scope.ownerTaskArn,
          publicKey: expected.publicKey, nonce: expected.nonce });
        const draftBytes = Buffer.from(response.draftCheckpoint, "base64url");
        try {
          const draftCheckpoint = decodeHostedHandoff(draftBytes, {
            candidateId: scope.candidateId, runId: expected.runId, job: expected.job, employerHost: scope.siteHost,
          });
          if (draftCheckpoint.formUrl !== expected.formUrl || draftCheckpoint.resumeSha256 !== expected.resumeSha256
            || draftCheckpoint.capturedAt !== siteCapture.capturedAt
            || !isDeepStrictEqual(draftCheckpoint.browserState, siteCapture.browserState)) {
            throw new Error("Captured form does not match the approved draft");
          }
          return { siteCapture, draftCheckpoint };
        } finally { draftBytes.fill(0); }
      } finally { bytes.fill(0); }
    },
    async fixtureDraft(scope: SiteBrowserRelayScope): Promise<string> {
      const bytes = await send({ operation: "fixture-draft", scope });
      try { return z.strictObject({ value: z.string().max(1024) }).parse(JSON.parse(bytes.toString("utf8"))).value; }
      finally { bytes.fill(0); }
    },
    screen: (scope: SiteBrowserRelayScope) => send({ operation: "screen", scope }),
    async input(scope: SiteBrowserRelayScope, command: SiteBrowserInput): Promise<void> {
      await send({ operation: "input", scope, command });
    },
  };
}

/** Construct inside the task. Only the VPC broker's client certificate is
 * admitted. The owner callbacks check the exact live handoff on every call. */
export function createPrivateSiteBrowserServer(config: {
  tls: Pick<ServerOptions, "key" | "cert" | "ca">;
  brokerFingerprint: string;
  owner: {
    screen(scope: SiteBrowserRelayScope): Promise<Uint8Array>;
    fixtureDraft?(scope: SiteBrowserRelayScope): Promise<string>;
    capture?(scope: SiteBrowserRelayScope): Promise<CapturedDraft>;
    input(scope: SiteBrowserRelayScope, command: SiteBrowserInput): Promise<void>;
  };
}) {
  if (!fingerprintPattern.test(config.brokerFingerprint)) throw new Error("Invalid relay broker certificate");
  return createServer({ ...config.tls, requestCert: true, rejectUnauthorized: true, minVersion: "TLSv1.3",
    maxHeaderSize: 8192, requestTimeout: 6500, headersTimeout: 5000,
  }, (req, res) => {
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("Connection", "close");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const socket = req.socket as TLSSocket;
    if (!socket.authorized || socket.getPeerCertificate().fingerprint256 !== config.brokerFingerprint) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST" || req.url !== relayPath || req.headers["content-type"] !== "application/json") {
      res.writeHead(404).end();
      return;
    }
    void (async () => {
      const bytes = await readBounded(req, maxCommandBytes);
      let parsed: RequestCommand;
      try { parsed = commandSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
      finally { bytes.fill(0); }
      if (parsed.operation === "input") {
        await config.owner.input(parsed.scope, parsed.command);
        res.writeHead(204).end();
        return;
      }
      if (parsed.operation === "fixture-draft") {
        const value = await config.owner.fixtureDraft?.(parsed.scope);
        if (typeof value !== "string" || value.length > 1024) throw new Error("Fixture draft is unavailable");
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value }));
        return;
      }
      if (parsed.operation === "capture") {
        const capture = await config.owner.capture?.(parsed.scope);
        if (!capture) throw new Error("Site capture is unavailable");
        const draft = encodeHostedHandoff(capture.draftCheckpoint);
        try {
          const payload = Buffer.from(JSON.stringify({ siteCapture: capture.siteCapture,
            draftCheckpoint: draft.toString("base64url") }), "utf8");
          if (payload.byteLength > maxCaptureBytes) {
            payload.fill(0);
            throw new Error("Site capture is oversized");
          }
          res.once("close", () => payload.fill(0));
          res.writeHead(200, { "content-type": "application/json" }).end(payload);
        } finally { draft.fill(0); }
        return;
      }
      const image = await config.owner.screen(parsed.scope);
      if (image.byteLength < 3 || image.byteLength > maxFrameBytes) throw new Error("Relay frame size is invalid");
      res.writeHead(200, { "content-type": "image/jpeg" }).end(image);
    })().catch(() => res.writeHead(503).end());
  });
}

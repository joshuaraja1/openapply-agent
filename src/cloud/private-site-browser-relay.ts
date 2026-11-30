import { createServer, request, type ServerOptions } from "node:https";
import { checkServerIdentity, type ConnectionOptions, type TLSSocket } from "node:tls";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { siteBrowserInput, type SiteBrowserInput, type SiteBrowserRelayScope }
  from "../hosted/site-browser-relay-http.js";

const scopeSchema = z.strictObject({ candidateId: z.uuid(), handoffId: z.uuid(),
  ownerTaskArn: z.string().max(256), siteHost: z.string().max(253) });
const commandSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("fixture-draft"), scope: scopeSchema }),
  z.strictObject({ operation: z.literal("screen"), scope: scopeSchema }),
  z.strictObject({ operation: z.literal("input"), scope: scopeSchema, command: siteBrowserInput }),
]);
type RequestCommand = z.infer<typeof commandSchema>;
const maxCommandBytes = 12 * 1024;
const maxFrameBytes = 1024 * 1024;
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
  resolvePeer(scope: SiteBrowserRelayScope): Promise<{ address: string; fingerprint: string; certificate?: string }>;
}) {
  async function send(command: RequestCommand): Promise<Buffer> {
    const peer = await options.resolvePeer(command.scope);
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
      const image = await config.owner.screen(parsed.scope);
      if (image.byteLength < 3 || image.byteLength > maxFrameBytes) throw new Error("Relay frame size is invalid");
      res.writeHead(200, { "content-type": "image/jpeg" }).end(image);
    })().catch(() => res.writeHead(503).end());
  });
}

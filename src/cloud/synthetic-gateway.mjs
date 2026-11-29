import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

const fixture = Buffer.from(JSON.stringify({ version: 1, kind: "openapply-synthetic-gateway", employerSubmission: false }));
const port = Number(process.env.PORT ?? "8080");
const token = process.env.OPENAPPLY_SYNTHETIC_GATEWAY_TOKEN;

export function makeSyntheticGateway(expectedToken) {
  if (typeof expectedToken !== "string" || !/^[\x21-\x7e]{32,}$/.test(expectedToken)) {
    throw new Error("Gateway token unavailable");
  }
  return createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    if (request.url === "/healthz" && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
      return;
    }
    const supplied = request.headers["x-openapply-drill-token"];
    const suppliedBytes = Buffer.from(typeof supplied === "string" ? supplied : "");
    const expectedBytes = Buffer.from(expectedToken);
    const authorized = suppliedBytes.length === expectedBytes.length
      && timingSafeEqual(suppliedBytes, expectedBytes);
    if (!authorized) {
      response.writeHead(403);
      response.end();
      return;
    }
    if (request.url !== "/synthetic/fixture" || !["GET", "HEAD"].includes(request.method)) {
      response.writeHead(405, { allow: "GET, HEAD" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "content-length": fixture.length });
    response.end(request.method === "HEAD" ? undefined : fixture);
  });
}

if (process.env.OPENAPPLY_SYNTHETIC_GATEWAY_MAIN === "1") {
  if (typeof token !== "string" || !/^[\x21-\x7e]{32,}$/.test(token)
    || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Synthetic gateway configuration unavailable");
  }
  const server = makeSyntheticGateway(token);
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  server.listen(port, "0.0.0.0");
}

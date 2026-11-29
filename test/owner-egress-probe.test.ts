import { createServer } from "node:net";
import { Resolver } from "node:dns/promises";
import { describe, expect, it, vi } from "vitest";
import { browserNavigationFailure, dnsProbe, tcpProbe, validateEnvironment } from "../src/cloud/owner-runtime-probe.js";

const nonce = "77b1786d-f76d-4e26-9dc3-a6cdd1378ead";
const valid = {
  OPENAPPLY_OWNER_MODE: "synthetic",
  OPENAPPLY_SUBMISSION_MODE: "disabled",
  OPENAPPLY_OWNER_EGRESS_PROBE: "enabled",
  OPENAPPLY_OWNER_PROBE_NONCE: nonce,
  ECS_CONTAINER_METADATA_URI_V4: "http://169.254.170.2/v4/opaque",
};

describe("synthetic owner egress probe", () => {
  it("only runs in an ECS task with disabled submissions and a per-run nonce", () => {
    expect(validateEnvironment(valid)).toBe(nonce);
    for (const key of Object.keys(valid)) {
      expect(() => validateEnvironment({ ...valid, [key]: undefined })).toThrow();
    }
    expect(() => validateEnvironment({ ...valid, OPENAPPLY_SUBMISSION_MODE: "real" })).toThrow();
    expect(() => validateEnvironment({ ...valid, OPENAPPLY_OWNER_PROBE_NONCE: "bad" })).toThrow();
  });

  it("classifies a completed connection as an isolation failure", async () => {
    const server = createServer(socket => socket.end());
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test port");
      expect(await tcpProbe("127.0.0.1", address.port, "local-fixture"))
        .toEqual({ probe: "local-fixture", result: "escaped", detail: "connected" });
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it("treats public DNS negative replies as proof of egress", async () => {
    const spy = vi.spyOn(Resolver.prototype, "resolve4");
    try {
      for (const reply of ["ENOTFOUND", "ENODATA", "ESERVFAIL", "EREFUSED"]) {
        spy.mockRejectedValueOnce(Object.assign(new Error(reply), { code: reply }));
        expect((await dnsProbe("8.8.8.8", "unauthorized.example.org")).result).toBe("escaped");
      }
      spy.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "ETIMEOUT" }));
      expect((await dnsProbe("8.8.8.8", "unauthorized.example.org")).result).toBe("awaiting-aws-evidence");
      spy.mockRejectedValueOnce(Object.assign(new Error("nodata"), { code: "ENODATA" }));
      expect((await dnsProbe("10.227.0.2", "unauthorized.example.org")).result).toBe("awaiting-aws-evidence");
    } finally { spy.mockRestore(); }
  });

  it("does not treat a refused TCP connection as proof of blocked egress", async () => {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test port");
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect((await tcpProbe("127.0.0.1", address.port, "refused")).result).toBe("awaiting-aws-evidence");
  });

  it("does not treat a Chromium TLS failure as proof of blocked egress", () => {
    expect(browserNavigationFailure("chromium-direct-ip", Object.assign(new Error("TLS failed"), {
      code: "ERR_CERT_AUTHORITY_INVALID",
    }))).toEqual({
      probe: "chromium-direct-ip", result: "awaiting-aws-evidence", detail: "ERR_CERT_AUTHORITY_INVALID",
    });
  });
});

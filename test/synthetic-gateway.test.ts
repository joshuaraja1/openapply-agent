import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { makeSyntheticGateway } from "../src/cloud/synthetic-gateway.mjs";
import { runSyntheticGatewayDrill } from "../src/cloud/synthetic-gateway-client.mjs";

const token = "synthetic-only-token-with-at-least-32-bytes";

describe("synthetic private gateway", () => {
  it("rejects a drill token with a trailing newline before any request", async () => {
    const malformed = `${token}\n`;
    expect(() => makeSyntheticGateway(malformed)).toThrow("Gateway token unavailable");
    await expect(runSyntheticGatewayDrill("http://127.0.0.1:8080/", malformed))
      .rejects.toThrow("Synthetic gateway drill configuration unavailable");
  });

  it("serves only an authorized read-only fixture", async () => {
    const server = makeSyntheticGateway(token);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No server address");
      const url = `http://127.0.0.1:${address.port}`;
      await expect(runSyntheticGatewayDrill(`${url}/`, token)).resolves.toBeUndefined();
      expect((await fetch(`${url}/synthetic/fixture`)).status).toBe(403);
      expect((await fetch(`${url}/synthetic/fixture`, {
        headers: { "x-openapply-drill-token": "wrong" },
      })).status).toBe(403);
      const response = await fetch(`${url}/synthetic/fixture`, {
        headers: { "x-openapply-drill-token": token },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        version: 1, kind: "openapply-synthetic-gateway", employerSubmission: false,
      });
      const head = await fetch(`${url}/synthetic/fixture`, {
        method: "HEAD", headers: { "x-openapply-drill-token": token },
      });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect((await fetch(`${url}/synthetic/fixture`, {
        method: "POST", headers: { "x-openapply-drill-token": token }, body: "x",
      })).status).toBe(405);
      expect((await fetch(`${url}/elsewhere`, {
        headers: { "x-openapply-drill-token": token },
      })).status).toBe(405);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps the staging stack opt-in, private, and separate from browser task", () => {
    const template = readFileSync(new URL("../deploy/aws/synthetic-gateway-staging.yaml",
      import.meta.url), "utf8");
    expect(template).toContain("Default: 'false'");
    expect(template).toContain("Scheme: internal");
    expect(template).toContain("AssignPublicIp: DISABLED");
    expect(template).toContain("GatewayTaskRole:");
    expect(template).toContain("GatewayTaskSecurityGroup:");
    expect(template).toContain("ReviewedToGatewayEgress:");
    expect(template).toContain("SyntheticDrillClientTaskDefinition:");
    expect(template).toContain("OPENAPPLY_SYNTHETIC_GATEWAY_URL");
    expect(template).not.toMatch(/NatGateway|InternetGateway|CidrIp:\s*0\.0\.0\.0\/0|Action:\s*(?:s3:PutObject|dynamodb:UpdateItem)/);
  });
});

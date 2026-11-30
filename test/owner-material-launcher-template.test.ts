import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("owner launcher Lambda templates", () => {
  it.each(["owner-read-launcher-staging.yaml", "owner-material-launcher-staging.yaml"])(
    "%s leaves AWS_REGION to the Lambda runtime", filename => {
      const template = readFileSync(new URL(`../deploy/aws/${filename}`, import.meta.url), "utf8");
      expect(template).not.toMatch(/^\s+AWS_REGION:/m);
    });
});

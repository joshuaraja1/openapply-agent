import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const source = "cloud/staging-login";

describe("online app install assets", () => {
  it("provides real 192 and 512 pixel PNG icons with a same-origin app scope", async () => {
    const manifest = JSON.parse(await readFile(`${source}/manifest.webmanifest`, "utf8"));
    expect(manifest).toMatchObject({ id: "/", start_url: "/", scope: "/",
      display: "standalone", name: "OpenApply" });
    for (const size of [192, 512]) {
      const icon = manifest.icons.find((entry: { sizes?: string }) => entry.sizes === `${size}x${size}`);
      expect(icon).toMatchObject({ src: `/openapply-icon-${size}.png`, type: "image/png" });
      const bytes = await readFile(`${source}${icon.src}`);
      expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(bytes.readUInt32BE(16)).toBe(size);
      expect(bytes.readUInt32BE(20)).toBe(size);
    }
    const html = await readFile(`${source}/index.html`, "utf8");
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"');
    expect(html).toContain('rel="apple-touch-icon" href="/apple-touch-icon.png"');
  });
});

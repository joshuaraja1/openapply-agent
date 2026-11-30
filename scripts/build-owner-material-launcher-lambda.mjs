import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const directory = resolve("dist-hosted/owner-material-launcher");
const entry = resolve(directory, "index.js");
const archive = resolve("dist-hosted/owner-material-launcher.zip");
mkdirSync(directory, { recursive: true });
await build({ entryPoints: ["src/cloud/aws-owner-material-launcher-lambda.ts"],
  bundle: true, platform: "node", target: "node22", format: "cjs",
  packages: "bundle", outfile: entry });
rmSync(archive, { force: true });
const result = spawnSync("zip", ["-j", "-X", archive, entry], { encoding: "utf8" });
if (result.error || result.status !== 0)
  throw new Error("Owner material launcher ZIP build failed");
const bytes = readFileSync(archive);
const sha256 = createHash("sha256").update(bytes).digest("hex");
process.stdout.write(`${archive} sha256:${sha256} bytes:${bytes.byteLength}\n`);

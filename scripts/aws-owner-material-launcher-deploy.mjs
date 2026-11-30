/** Prepares a disabled CloudFormation change set only after verifying the
 * exact versioned Lambda ZIP. Never executes a change set. */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

const MAX_ZIP_BYTES = 16 * 1024 * 1024;
const templatePath = resolve("deploy/aws/owner-material-launcher-staging.yaml");

export async function assertReviewedLauncherZip(input, s3) {
  const { bucket, key, version, sha256 } = input;
  if (typeof bucket !== "string" || !/^[a-z0-9][a-z0-9.-]{2,62}$/.test(bucket)
    || typeof key !== "string" || !key || key.length > 1024
    || typeof version !== "string" || !version || version.length > 256
    || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error("Reviewed owner launcher ZIP coordinates are unavailable");
  const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key,
    VersionId: version }));
  if (object.VersionId !== version || !object.Body
    || (object.ContentLength ?? 0) > MAX_ZIP_BYTES)
    throw new Error("Reviewed owner launcher ZIP version is unavailable");
  const hash = createHash("sha256");
  const reader = object.Body.transformToWebStream().getReader();
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_ZIP_BYTES) throw new Error("Reviewed owner launcher ZIP is oversized");
      hash.update(part.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (bytes < 4 || hash.digest("hex") !== sha256)
    throw new Error("Reviewed owner launcher ZIP digest mismatch");
  return { bucket, key, version, sha256, bytes };
}

/** The caller can inject a fake CloudFormation runner. Even a verified ZIP
 * cannot prepare an enabled stack through this command. */
export async function prepareOwnerMaterialLauncherChangeSet(manifest, s3, runCloudFormation) {
  if (!manifest || typeof manifest !== "object"
    || typeof manifest.stackName !== "string"
    || !/^openapply-staging-owner-material-launcher-[a-z0-9-]+$/.test(manifest.stackName)
    || !["CREATE", "UPDATE"].includes(manifest.changeSetType)
    || !manifest.parameters || typeof manifest.parameters !== "object"
    || manifest.parameters.EnableOwnerMaterialLaunch !== "false")
    throw new Error("Disabled owner launcher change set configuration is required");
  const reviewed = await assertReviewedLauncherZip(manifest.zip, s3);
  const parameters = { ...manifest.parameters,
    LambdaCodeBucket: reviewed.bucket, LambdaCodeKey: reviewed.key,
    LambdaCodeObjectVersion: reviewed.version,
    ReviewedLambdaZipSha256: reviewed.sha256 };
  if (Object.entries(parameters).some(([key, value]) =>
    !/^[A-Za-z][A-Za-z0-9]*$/.test(key) || typeof value !== "string"))
    throw new Error("Owner launcher parameters are invalid");
  const template = readFileSync(templatePath, "utf8");
  if (typeof manifest.templateSha256 !== "string"
    || createHash("sha256").update(template).digest("hex") !== manifest.templateSha256)
    throw new Error("Owner launcher template digest mismatch");
  const changeSetName = `owner-material-launcher-disabled-${randomUUID()}`;
  await runCloudFormation({ stackName: manifest.stackName,
    changeSetType: manifest.changeSetType, changeSetName, parameters,
    templatePath });
  return { changeSetName, verifiedZipSha256: reviewed.sha256, bytes: reviewed.bytes };
}

function aws(args) {
  const result = spawnSync("aws", args, { encoding: "utf8", stdio: "inherit" });
  if (result.error || result.status !== 0)
    throw new Error("CloudFormation change set preparation failed");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifestPath = process.argv[2];
  if (!manifestPath || process.argv.length !== 3)
    throw new Error("Usage: node scripts/aws-owner-material-launcher-deploy.mjs manifest.json");
  const manifest = JSON.parse(readFileSync(resolve(manifestPath), "utf8"));
  const s3 = new S3Client({});
  try {
    const outcome = await prepareOwnerMaterialLauncherChangeSet(manifest, s3,
      async ({ stackName, changeSetType, changeSetName, parameters }) => {
        const directory = mkdtempSync(join(tmpdir(), "openapply-material-cfn-"));
        const parameterPath = join(directory, "parameters.json");
        try {
          writeFileSync(parameterPath, JSON.stringify(Object.entries(parameters)
            .map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }))),
          { mode: 0o600 });
          aws(["cloudformation", "validate-template", "--template-body",
            `file://${templatePath}`]);
          aws(["cloudformation", "create-change-set", "--stack-name", stackName,
            "--change-set-name", changeSetName, "--change-set-type", changeSetType,
            "--template-body", `file://${templatePath}`, "--capabilities",
            "CAPABILITY_NAMED_IAM", "--parameters", `file://${parameterPath}`]);
        } finally { rmSync(directory, { recursive: true, force: true }); }
      });
    process.stdout.write(`Prepared disabled change set ${outcome.changeSetName}; ZIP sha256:${outcome.verifiedZipSha256}. Not executed.\n`);
  } finally { s3.destroy(); }
}

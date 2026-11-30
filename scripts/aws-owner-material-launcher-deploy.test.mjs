import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertReviewedLauncherZip, prepareOwnerMaterialLauncherChangeSet }
  from "./aws-owner-material-launcher-deploy.mjs";

const bytes = Buffer.from("PK\u0003\u0004fictional Lambda ZIP fixture");
const digest = createHash("sha256").update(bytes).digest("hex");
const zip = { bucket: "openapply-staging-code", key: "reviewed/owner-material.zip",
  version: "fixture-version-1", sha256: digest };
const templateSha256 = createHash("sha256")
  .update(readFileSync("deploy/aws/owner-material-launcher-staging.yaml"))
  .digest("hex");
const manifest = { stackName: "openapply-staging-owner-material-launcher-fixture",
  changeSetType: "CREATE", templateSha256, zip,
  parameters: { EnableOwnerMaterialLaunch: "false" } };

function fakeS3(version = zip.version, body = bytes) {
  return { send: async () => ({ VersionId: version, ContentLength: body.byteLength,
    Body: { transformToWebStream: () => new ReadableStream({
      start(controller) { controller.enqueue(body); controller.close(); },
    }) } }) };
}

test("checks exact S3 ZIP version and digest before CloudFormation", async () => {
  const calls = [];
  const result = await prepareOwnerMaterialLauncherChangeSet(manifest, fakeS3(),
    async input => { calls.push(input); });
  assert.equal(result.verifiedZipSha256, digest);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].parameters.EnableOwnerMaterialLaunch, "false");
  assert.equal(calls[0].parameters.LambdaCodeObjectVersion, zip.version);
  assert.equal(calls[0].parameters.ReviewedLambdaZipSha256, digest);
  assert.ok(calls[0].changeSetName.startsWith("owner-material-launcher-disabled-"));
});

test("wrong version, digest, template, or enabled mode never calls CloudFormation", async () => {
  const calls = [];
  const run = async input => { calls.push(input); };
  await assert.rejects(() => prepareOwnerMaterialLauncherChangeSet(manifest,
    fakeS3("other-version"), run));
  await assert.rejects(() => prepareOwnerMaterialLauncherChangeSet({ ...manifest,
    zip: { ...zip, sha256: "0".repeat(64) } }, fakeS3(), run));
  await assert.rejects(() => prepareOwnerMaterialLauncherChangeSet({ ...manifest,
    templateSha256: "0".repeat(64) }, fakeS3(), run));
  await assert.rejects(() => prepareOwnerMaterialLauncherChangeSet({ ...manifest,
    parameters: { EnableOwnerMaterialLaunch: "true" } }, fakeS3(), run));
  assert.equal(calls.length, 0);
});

test("standalone preflight reports the verified bounded ZIP", async () => {
  assert.deepEqual(await assertReviewedLauncherZip(zip, fakeS3()),
    { ...zip, bytes: bytes.byteLength });
});

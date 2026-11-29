import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { assertReviewedReadCode } from "./aws-trusted-read-code-preflight.mjs";

const bytes = Buffer.from("PK\x03\x04reviewed reader fixture");
const input = { bucket: "reviewed-code-bucket", key: "reader/reviewed.zip",
  version: "object-version-1", sha256: createHash("sha256").update(bytes).digest("hex") };

function fakeS3(version = input.version, body = bytes) {
  return { send: async command => {
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Bucket, input.bucket);
    assert.equal(command.input.Key, input.key);
    assert.equal(command.input.VersionId, input.version);
    return { VersionId: version, ContentLength: body.byteLength,
      Body: { transformToWebStream: () => new ReadableStream({
        start(controller) { controller.enqueue(body); controller.close(); },
      }) } };
  } };
}

test("pins the exact reviewed ZIP version and digest", async () => {
  const result = await assertReviewedReadCode(input, fakeS3());
  assert.equal(result.bytes, bytes.byteLength);
  assert.equal(result.version, input.version);
});

test("rejects changed version or content before route provisioning", async () => {
  await assert.rejects(assertReviewedReadCode(input, fakeS3("object-version-2")), /version/);
  await assert.rejects(assertReviewedReadCode(input, fakeS3(input.version,
    Buffer.from("PK\x03\x04different code"))), /digest mismatch/);
  await assert.rejects(assertReviewedReadCode({ ...input, version: "" }, fakeS3()), /coordinates/);
});

import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export const siteBrowserServerName = "site-browser.openapply.internal";
const runOpenssl = promisify(execFile);

export function inspectSiteBrowserCertificate(pem: string, now = new Date()): X509Certificate {
  if (pem.length > 2048 || !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?$/.test(pem)) {
    throw new Error("Browser task certificate is invalid");
  }
  const cert = new X509Certificate(pem);
  const start = Date.parse(cert.validFrom);
  const end = Date.parse(cert.validTo);
  if (!cert.checkHost(siteBrowserServerName, { subject: "never", wildcards: false })
    || !cert.verify(cert.publicKey) || !Number.isFinite(start) || !Number.isFinite(end)
    || end - start > 24 * 60 * 60 * 1000 || start > now.getTime() || end <= now.getTime()) {
    throw new Error("Browser task certificate is invalid");
  }
  return cert;
}

/** Generate only in the private Fargate owner. Publish the public certificate
 * through its authenticated bootstrap. The private key stays with the task. */
export async function generateSiteBrowserCertificate() {
  const directory = await mkdtemp(join(tmpdir(), "openapply-site-tls-"));
  try {
    const keyPath = join(directory, "key.pem");
    const certificatePath = join(directory, "cert.pem");
    await runOpenssl("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
      "-nodes", "-days", "1", "-batch", "-subj", `/CN=${siteBrowserServerName}`,
      "-addext", `subjectAltName=DNS:${siteBrowserServerName}`, "-keyout", keyPath, "-out", certificatePath],
    { timeout: 5000, maxBuffer: 8192 });
    const cert = await readFile(certificatePath, "utf8");
    const fingerprint = inspectSiteBrowserCertificate(cert).fingerprint256;
    return { key: await readFile(keyPath), cert, fingerprint };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

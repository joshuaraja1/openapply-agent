import { DecryptCommand, EncryptCommand, type KMSClient } from "@aws-sdk/client-kms";
import { z } from "zod";

const uuid = z.uuid().refine(value => value === value.toLowerCase());
export const profileCursor = z.string().regex(/^[A-Za-z0-9_-]{24,2048}$/);

export class InvalidProfileCursorError extends Error {
  constructor() { super("Invalid profile cursor"); }
}

export interface ProfileCursorCodec {
  encode(candidateId: string, subjectId: string, artifactId: string): Promise<string>;
  decode(candidateId: string, subjectId: string, cursor: string): Promise<string>;
}

/** KMS authenticated encryption keeps the DynamoDB key out of the URL.
 * The encryption context binds every cursor to one verified identity. */
export class KmsProfileCursorCodec implements ProfileCursorCodec {
  constructor(private readonly kms: Pick<KMSClient, "send">, private readonly keyId: string) {
    if (!keyId.trim()) throw new Error("Profile cursor KMS key required");
  }

  private context(candidateId: string, subjectId: string) {
    return { application: "openapply", purpose: "profile-history-cursor", version: "1",
      candidateId: uuid.parse(candidateId), subjectId };
  }

  async encode(candidateId: string, subjectId: string, artifactId: string): Promise<string> {
    const plaintext = Buffer.from(uuid.parse(artifactId), "utf8");
    try {
      const result = await this.kms.send(new EncryptCommand({ KeyId: this.keyId,
        Plaintext: plaintext, EncryptionContext: this.context(candidateId, subjectId) }));
      if (!result.CiphertextBlob?.length) throw new Error("Profile cursor encryption failed");
      return Buffer.from(result.CiphertextBlob).toString("base64url");
    } finally { plaintext.fill(0); }
  }

  async decode(candidateId: string, subjectId: string, cursor: string): Promise<string> {
    if (!profileCursor.safeParse(cursor).success) throw new InvalidProfileCursorError();
    const blob = Buffer.from(cursor, "base64url");
    if (blob.toString("base64url") !== cursor) throw new InvalidProfileCursorError();
    try {
      const result = await this.kms.send(new DecryptCommand({ KeyId: this.keyId,
        CiphertextBlob: blob, EncryptionContext: this.context(candidateId, subjectId) }));
      if (!result.Plaintext) throw new InvalidProfileCursorError();
      const plaintext = Buffer.from(result.Plaintext);
      try { return uuid.parse(plaintext.toString("utf8")); }
      catch { throw new InvalidProfileCursorError(); }
      finally { plaintext.fill(0); }
    } catch (error) {
      if (error instanceof InvalidProfileCursorError || (error instanceof Error
        && error.name === "InvalidCiphertextException")) throw new InvalidProfileCursorError();
      throw error;
    } finally { blob.fill(0); }
  }
}

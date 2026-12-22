import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { hasText } from "./text.js";

/**
 * AES-256-GCM with a base64 32-byte key. Output: base64(iv||ct||tag), or
 * "v2." + the same when an AAD context is given. Format used by the bun
 * servers' crypto.ts (mal, plaid, gateway).
 */
export function createSealer(keyBase64: string, keyName = "ENCRYPTION_KEY") {
  const key = Buffer.from(keyBase64, "base64");
  if (key.length !== 32) {
    throw new Error(`${keyName} must be 32 bytes of base64`);
  }
  return {
    seal(plaintext: string, context?: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      if (hasText(context)) cipher.setAAD(Buffer.from(context));
      const enc = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
      ]);
      return (
        (hasText(context) ? "v2." : "") +
        Buffer.concat([iv, enc, cipher.getAuthTag()]).toString("base64")
      );
    },
    open(sealed: string, context?: string): string {
      if (hasText(context) !== sealed.startsWith("v2."))
        throw new Error("Credential context mismatch");
      const raw = Buffer.from(
        hasText(context) ? sealed.slice(3) : sealed,
        "base64",
      );
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(raw.length - 16);
      const enc = raw.subarray(12, raw.length - 16);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      if (hasText(context)) decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString(
        "utf8",
      );
    },
  };
}

/**
 * AES-256-GCM with a hex 32-byte key, bound to a user id through AAD
 * `${aadPrefix}:v1:${userId}`. Output: "v1.<nonce>.<tag>.<data>" (hex).
 * Format used by the node servers' CredentialCipher (vercel, op, duffel).
 */
export class ConnectionCipher {
  private readonly key: Buffer;
  constructor(
    keyHex: string,
    private readonly aadPrefix: string,
    keyName = "CONNECTION_ENCRYPTION_KEY",
  ) {
    if (!/^[a-fA-F0-9]{64}$/.test(keyHex))
      throw new Error(`${keyName} must be 32 bytes encoded as hex`);
    this.key = Buffer.from(keyHex, "hex");
  }

  private aad(userId: string): Buffer {
    return Buffer.from(`${this.aadPrefix}:v1:${userId}`);
  }

  encrypt(userId: string, plaintext: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(this.aad(userId));
    const data = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
    ]);
    return [
      "v1",
      nonce.toString("hex"),
      cipher.getAuthTag().toString("hex"),
      data.toString("hex"),
    ].join(".");
  }

  decrypt(userId: string, encrypted: string): string {
    const parts = encrypted.split(".");
    if (parts.length !== 4 || parts[0] !== "v1")
      throw new Error("Invalid encrypted connection");
    const [, nonce, tag, data] = parts;
    if (nonce === undefined || tag === undefined || data === undefined)
      throw new Error("Invalid encrypted connection");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(nonce, "hex"),
    );
    decipher.setAAD(this.aad(userId));
    decipher.setAuthTag(Buffer.from(tag, "hex"));
    return Buffer.concat([
      decipher.update(Buffer.from(data, "hex")),
      decipher.final(),
    ]).toString("utf8");
  }
}

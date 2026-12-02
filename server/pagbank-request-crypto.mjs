import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export function getPagBankRequestEncryptionKey(env = process.env) {
  const encoded = String(env.PAGBANK_REQUEST_ENCRYPTION_KEY || "").trim();
  if (!encoded) return null;
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return null;
  const key = Buffer.from(encoded, "base64");
  return key.length === 32 && key.toString("base64") === encoded ? key : null;
}

export function encryptPagBankRequest(body, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("PAGBANK_REQUEST_ENCRYPTION_KEY must decode to 32 bytes.");
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64")
  };
}

export function decryptPagBankRequest(payload, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32 || payload?.version !== 1) {
    throw new Error("The PagBank request payload cannot be decrypted.");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.authTag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(payload.ciphertext, "base64")),
      decipher.final()
    ]).toString("utf8");
  } catch {
    throw new Error("The PagBank request payload cannot be decrypted.");
  }
}

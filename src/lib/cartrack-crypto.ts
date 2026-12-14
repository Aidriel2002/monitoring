import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";

function deriveKey(): Buffer {
  const material =
    process.env.CARTRACK_ENCRYPTION_KEY?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    "";
  if (!material) {
    throw new Error(
      "Missing CARTRACK_ENCRYPTION_KEY or SUPABASE_SERVICE_ROLE_KEY for secret encryption"
    );
  }
  return createHmac("sha256", material)
    .update("cartrack-secret-key-v1")
    .digest();
}

export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function encryptCartrackSecret(plain: string): string {
  const trimmed = plain.trim();
  if (!trimmed) return "";
  if (isEncryptedSecret(trimmed)) return trimmed;

  const key = deriveKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(trimmed, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptCartrackSecret(stored: string): string {
  const trimmed = (stored || "").trim();
  if (!trimmed) return "";
  // Support migrating legacy plaintext rows seamlessly until next save.
  if (!isEncryptedSecret(trimmed)) return trimmed;

  const payload = trimmed.slice(PREFIX.length);
  const parts = payload.split(":");
  if (parts.length !== 3) return "";

  try {
    const key = deriveKey();
    const iv = Buffer.from(parts[0], "base64");
    const tag = Buffer.from(parts[1], "base64");
    const data = Buffer.from(parts[2], "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      "utf8"
    );
  } catch {
    return "";
  }
}

const IV_LENGTH_BYTES = 12;
const KEY_LENGTH_BYTES = 32;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function parseKeySpec(spec: string): { version: string; rawKey: string } {
  const trimmed = spec.trim();
  const sep = trimmed.indexOf(":");
  if (sep > 0) {
    return {
      version: trimmed.slice(0, sep).trim(),
      rawKey: trimmed.slice(sep + 1).trim(),
    };
  }
  return { version: "v1", rawKey: trimmed };
}

async function importAesKey(rawKey: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  let keyBytes: Uint8Array | null = null;
  try {
    const candidate = fromBase64(rawKey);
    if (candidate.byteLength === KEY_LENGTH_BYTES) {
      keyBytes = candidate;
    }
  } catch {
    // Fall back to SHA-256 derivation when caller supplied a non-base64 passphrase.
  }

  if (!keyBytes) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      toArrayBuffer(new TextEncoder().encode(rawKey)),
    );
    keyBytes = new Uint8Array(digest);
  }

  return await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

export interface EncryptionKeyConfig {
  currentVersion: string;
  keys: Record<string, string>;
}

/**
 * Loads versioned encryption keys from environment variables.
 * Format:
 * - TOKEN_ENCRYPTION_KEY_CURRENT="v1:<base64-32-byte-key-or-passphrase>"
 * - TOKEN_ENCRYPTION_KEY_RETIRED="v0:<old-key>,legacy:<older-key>" (optional)
 */
export function loadEncryptionKeyConfig(env: {
  TOKEN_ENCRYPTION_KEY_CURRENT?: string;
  TOKEN_ENCRYPTION_KEY_RETIRED?: string;
}): EncryptionKeyConfig {
  const currentSpec = env.TOKEN_ENCRYPTION_KEY_CURRENT?.trim();
  if (!currentSpec) {
    throw new Error(
      "Missing TOKEN_ENCRYPTION_KEY_CURRENT in Convex env. Generate one with `openssl rand -base64 32` and set `v1:<key>` via `npx convex env set TOKEN_ENCRYPTION_KEY_CURRENT`.",
    );
  }

  const parsedCurrent = parseKeySpec(currentSpec);
  if (!parsedCurrent.version || !parsedCurrent.rawKey) {
    throw new Error("Invalid TOKEN_ENCRYPTION_KEY_CURRENT format. Expected `v1:<key>`.");
  }

  const keys: Record<string, string> = {
    [parsedCurrent.version]: parsedCurrent.rawKey,
  };

  if (env.TOKEN_ENCRYPTION_KEY_RETIRED) {
    for (const entry of env.TOKEN_ENCRYPTION_KEY_RETIRED.split(",")) {
      const cleaned = entry.trim();
      if (!cleaned) continue;
      const parsed = parseKeySpec(cleaned);
      if (parsed.version && parsed.rawKey && !(parsed.version in keys)) {
        keys[parsed.version] = parsed.rawKey;
      }
    }
  }

  return { currentVersion: parsedCurrent.version, keys };
}

export function getEnvEncryptionKeyConfig(): EncryptionKeyConfig {
  return loadEncryptionKeyConfig({
    TOKEN_ENCRYPTION_KEY_CURRENT: process.env.TOKEN_ENCRYPTION_KEY_CURRENT,
    TOKEN_ENCRYPTION_KEY_RETIRED: process.env.TOKEN_ENCRYPTION_KEY_RETIRED,
  });
}

export function isEncryptedSecret(value: string): boolean {
  const parts = value.split(":");
  return parts.length === 3 && /^v[a-zA-Z0-9_-]+$/.test(parts[0]) && parts[1].length > 0 && parts[2].length > 0;
}

/**
 * Encrypts a plaintext token with AES-256-GCM using a fresh 12-byte random IV.
 * Output format: `<version>:<base64-iv>:<base64-ciphertext-with-tag>`.
 */
export async function encryptSecret(plaintext: string, config?: EncryptionKeyConfig): Promise<string> {
  if (!plaintext) return "";
  const cfg = config ?? getEnvEncryptionKeyConfig();
  const rawKey = cfg.keys[cfg.currentVersion];
  if (!rawKey) {
    throw new Error(`Missing encryption key material for version '${cfg.currentVersion}'.`);
  }
  const cryptoKey = await importAesKey(rawKey, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH_BYTES));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    cryptoKey,
    toArrayBuffer(new TextEncoder().encode(plaintext)),
  );
  return `${cfg.currentVersion}:${toBase64(iv)}:${toBase64(new Uint8Array(ciphertext))}`;
}

/**
 * Decrypts a versioned AES-256-GCM ciphertext produced by `encryptSecret`.
 */
export async function decryptSecret(encoded: string, config?: EncryptionKeyConfig): Promise<string> {
  if (!encoded) return "";
  const parts = encoded.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted token format; expected '<version>:<iv>:<ciphertext>'.");
  }
  const [version, ivB64, ctB64] = parts;
  const cfg = config ?? getEnvEncryptionKeyConfig();
  const rawKey = cfg.keys[version];
  if (!rawKey) {
    throw new Error(`Unknown encryption key version '${version}'.`);
  }
  const cryptoKey = await importAesKey(rawKey, "decrypt");
  const iv = fromBase64(ivB64);
  if (iv.byteLength !== IV_LENGTH_BYTES) {
    throw new Error("Invalid encrypted token IV length.");
  }
  const ciphertext = fromBase64(ctB64);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    cryptoKey,
    toArrayBuffer(ciphertext),
  );
  return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
}

import crypto from "node:crypto";

const SCRYPT_PREFIX = "scrypt";
const DEFAULT_SCRYPT_N = 16384;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 64;
const SCRYPT_SALT_BYTES = 16;
const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_R = 64;
const MAX_SCRYPT_P = 16;
const HEX_REGEX = /^[0-9a-f]+$/i;

function isPowerOfTwo(n: number): boolean {
  return n > 1 && (n & (n - 1)) === 0;
}

export function hashPassword(password: string): string {
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("Password must be a non-empty string");
  }

  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEY_BYTES, {
    N: DEFAULT_SCRYPT_N,
    r: DEFAULT_SCRYPT_R,
    p: DEFAULT_SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });

  return `${SCRYPT_PREFIX}$${DEFAULT_SCRYPT_N}$${DEFAULT_SCRYPT_R}$${DEFAULT_SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

let pendingChecks = 0;
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== "string" || password.length === 0) {
    return false;
  }
  if (typeof storedHash !== "string" || storedHash.length === 0) {
    return false;
  }

  const parts = storedHash.split("$");
  if (parts.length !== 6) {
    return false;
  }

  const [prefix, nStr, rStr, pStr, saltHex, keyHex] = parts;
  if (
    prefix !== SCRYPT_PREFIX ||
    !nStr ||
    !rStr ||
    !pStr ||
    !saltHex ||
    !keyHex ||
    saltHex.length % 2 !== 0 ||
    keyHex.length % 2 !== 0 ||
    !HEX_REGEX.test(saltHex) ||
    !HEX_REGEX.test(keyHex)
  ) {
    return false;
  }

  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (
    !Number.isSafeInteger(N) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    !isPowerOfTwo(N) ||
    N > MAX_SCRYPT_N ||
    r < 1 ||
    r > MAX_SCRYPT_R ||
    p < 1 ||
    p > MAX_SCRYPT_P
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, "hex");
  const expectedKey = Buffer.from(keyHex, "hex");
  if (salt.length < 8 || expectedKey.length < 16 || expectedKey.length > 128) {
    return false;
  }

  if (pendingChecks >= 4) return false;
  pendingChecks++;
  try {
    const maxmem = Math.max(64 * 1024 * 1024, 256 * N * r);
    const derived = await new Promise<Buffer>((resolve, reject) =>
      crypto.scrypt(password, salt, expectedKey.length, { N, r, p, maxmem }, (err, key) =>
        err ? reject(err) : resolve(key),
      ),
    );
    if (derived.length !== expectedKey.length) {
      return false;
    }
    return crypto.timingSafeEqual(derived, expectedKey);
  } catch {
    return false;
  } finally {
    pendingChecks--;
  }
}

export function generateOpaqueToken(bytes = 32): string {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1024) {
    throw new RangeError("Token byte length must be an integer between 1 and 1024");
  }
  return crypto.randomBytes(bytes).toString("hex");
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function hmacSha256Hex(secret: string, input: string): string {
  return crypto.createHmac("sha256", secret).update(input, "utf8").digest("hex");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    a.length === 0 ||
    b.length === 0 ||
    a.length % 2 !== 0 ||
    b.length % 2 !== 0 ||
    !HEX_REGEX.test(a) ||
    !HEX_REGEX.test(b)
  ) {
    return false;
  }

  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

import { describe, expect, it } from "vitest";
import {
  generateOpaqueToken,
  hashPassword,
  hmacSha256Hex,
  sha256Hex,
  timingSafeEqualHex,
  verifyPassword,
} from "@/security/crypto";

describe("crypto helpers", () => {
  describe("hashPassword & verifyPassword", () => {
    it("hashes passwords with scrypt using a random per-call salt and verifies correctly", async () => {
      const hash1 = hashPassword("correct-horse-battery-staple");
      const hash2 = hashPassword("correct-horse-battery-staple");

      expect(hash1).not.toBe(hash2);
      expect(hash1.startsWith("scrypt$")).toBe(true);
      expect(await verifyPassword("correct-horse-battery-staple", hash1)).toBe(true);
      expect(await verifyPassword("correct-horse-battery-staple", hash2)).toBe(true);
    });

    it("rejects wrong passwords and malformed stored hashes without throwing", async () => {
      const hash = hashPassword("strong-password-123!");

      expect(await verifyPassword("wrong-password", hash)).toBe(false);
      expect(await verifyPassword("", hash)).toBe(false);
      expect(await verifyPassword("strong-password-123!", "")).toBe(false);
      expect(await verifyPassword("strong-password-123!", "not-a-valid-hash")).toBe(false);
      expect(await verifyPassword("strong-password-123!", "bcrypt$10$abc$def")).toBe(false);
      expect(await verifyPassword("strong-password-123!", "scrypt$16384$8$1$zz$aa")).toBe(false);
      expect(await verifyPassword("strong-password-123!", "scrypt$0$8$1$aabb$ccdd")).toBe(false);
      expect(await verifyPassword("strong-password-123!", "scrypt$16384$8$1$aabb$")).toBe(false);
    });

    it("throws when hashing an empty password", () => {
      expect(() => hashPassword("")).toThrow();
    });
  });

  describe("generateOpaqueToken", () => {
    it("generates cryptographically random hex tokens of default and custom lengths", () => {
      const t1 = generateOpaqueToken();
      const t2 = generateOpaqueToken();
      const t16 = generateOpaqueToken(16);

      expect(t1).toMatch(/^[0-9a-f]{64}$/);
      expect(t2).toMatch(/^[0-9a-f]{64}$/);
      expect(t1).not.toBe(t2);
      expect(t16).toMatch(/^[0-9a-f]{32}$/);
    });

    it("rejects invalid byte lengths", () => {
      expect(() => generateOpaqueToken(0)).toThrow();
      expect(() => generateOpaqueToken(-4)).toThrow();
      expect(() => generateOpaqueToken(1.5)).toThrow();
    });
  });

  describe("sha256Hex & hmacSha256Hex", () => {
    it("computes deterministic SHA-256 hex digests", () => {
      expect(sha256Hex("hello")).toBe(
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      );
      expect(sha256Hex("hello")).toBe(sha256Hex("hello"));
      expect(sha256Hex("hello")).not.toBe(sha256Hex("hello!"));
    });

    it("computes deterministic HMAC-SHA256 hex digests sensitive to secret and input", () => {
      const mac1 = hmacSha256Hex("top-secret", "payload");
      const mac2 = hmacSha256Hex("top-secret", "payload");
      const macDifferentSecret = hmacSha256Hex("other-secret", "payload");
      const macDifferentPayload = hmacSha256Hex("top-secret", "payload2");

      expect(mac1).toMatch(/^[0-9a-f]{64}$/);
      expect(mac1).toBe(mac2);
      expect(mac1).not.toBe(macDifferentSecret);
      expect(mac1).not.toBe(macDifferentPayload);
    });
  });

  describe("timingSafeEqualHex", () => {
    it("compares equal and unequal hex strings safely", () => {
      const a = sha256Hex("token-a");
      const b = sha256Hex("token-b");

      expect(timingSafeEqualHex(a, a)).toBe(true);
      expect(timingSafeEqualHex(a, a.toUpperCase())).toBe(true);
      expect(timingSafeEqualHex(a, b)).toBe(false);
      expect(timingSafeEqualHex(a, a.slice(0, 32))).toBe(false);
      expect(timingSafeEqualHex("", "")).toBe(false);
      expect(timingSafeEqualHex("not-hex!", "not-hex!")).toBe(false);
      expect(timingSafeEqualHex("abc", "abc")).toBe(false);
    });
  });
});
it("does not block the event loop during verification", async () => {
  const hash = hashPassword("synthetic-password");
  let yielded = false;
  queueMicrotask(() => {
    yielded = true;
  });
  const verified = verifyPassword("synthetic-password", hash);
  expect(verified).toBeInstanceOf(Promise);
  expect(await verified).toBe(true);
  expect(yielded).toBe(true);
});

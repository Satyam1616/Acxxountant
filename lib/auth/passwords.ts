import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const hashPrefix = "scrypt$";
const scryptCost = 16384;

export const passwordSchema = z
  .string()
  .min(12, "Use at least 12 characters")
  .max(128, "Use 128 characters or fewer");

export function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Hash a password as `scrypt$<N>$<salt>$<hash>`. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: scryptCost });
  return `${hashPrefix}${scryptCost}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function isHashed(stored: string): boolean {
  return stored.startsWith(hashPrefix);
}

/** Verifies against a scrypt hash, or a plaintext bootstrap password from the environment. */
export function verifyPassword(password: string, stored: string): boolean {
  if (!isHashed(stored)) return safeEqual(password, stored);
  const [, cost, salt, hash] = stored.split("$");
  const n = Number(cost);
  if (!salt || !hash || !Number.isInteger(n) || n < 1024 || n > 1 << 20) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length, {
    N: n,
    maxmem: 256 * n * 8,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

let cachedDummyHash: string | undefined;

/** A hash nobody knows the password for, so unknown emails cost the same as wrong passwords. */
export function dummyHash(): string {
  cachedDummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  return cachedDummyHash;
}

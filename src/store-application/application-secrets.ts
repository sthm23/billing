import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

/** URL-safe random secret (`bytes` of entropy) */
export function newSecret(bytes: number): string {
  return randomBytes(bytes).toString('base64url');
}

/** Only the hash of a secret is stored */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Constant-time comparison of a presented secret with the stored hash */
export function secretMatches(secret: string, hash: string): boolean {
  const presented = Buffer.from(hashSecret(secret), 'hex');
  const stored = Buffer.from(hash, 'hex');

  return (
    presented.length === stored.length && timingSafeEqual(presented, stored)
  );
}

/** Same rule as `NewStoreOwnerDto.login` (POST /admin/stores) */
export const LOGIN_PATTERN = /^[A-Za-z0-9._]{3,40}$/;

const SUGGESTION_BASE_MAX = 36;

/**
 * Login variants to offer when the wanted one is taken: the wanted login + 3 digits.
 * Callers check them against the database and keep the free ones.
 */
export function loginCandidates(
  login: string,
  count = 8,
  random: (max: number) => number = (max) => randomInt(max),
): string[] {
  const base = login.slice(0, SUGGESTION_BASE_MAX);
  const result = new Set<string>();
  // Not an endless loop if `random` is dull: at most `count * 4` draws
  for (let i = 0; i < count * 4 && result.size < count; i++) {
    result.add(`${base}${100 + random(900)}`);
  }

  return [...result];
}

import {
  hashSecret,
  LOGIN_PATTERN,
  loginCandidates,
  newSecret,
  secretMatches,
} from './application-secrets';

describe('application secrets', () => {
  it('a secret matches only its own hash', () => {
    const secret = newSecret(32);

    expect(secretMatches(secret, hashSecret(secret))).toBe(true);
    expect(secretMatches(newSecret(32), hashSecret(secret))).toBe(false);
    expect(secretMatches('', hashSecret(secret))).toBe(false);
  });

  it('does not throw for a malformed stored hash', () => {
    expect(secretMatches('x', 'not-hex')).toBe(false);
  });

  it('secrets are URL-safe and unique', () => {
    const a = newSecret(16);

    expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(newSecret(16)).not.toBe(a);
  });
});

describe('loginCandidates', () => {
  it('gives distinct variants that satisfy the login rule', () => {
    const list = loginCandidates('sanjar_t');

    expect(new Set(list).size).toBe(list.length);
    expect(list.length).toBeGreaterThanOrEqual(3);
    list.forEach((c) => expect(c).toMatch(LOGIN_PATTERN));
  });

  it('keeps a 40-char login inside the limit', () => {
    const list = loginCandidates('a'.repeat(40));

    list.forEach((c) => expect(c.length).toBeLessThanOrEqual(40));
    list.forEach((c) => expect(c).toMatch(LOGIN_PATTERN));
  });

  it('stops when the random source repeats itself', () => {
    expect(loginCandidates('abc', 5, () => 7)).toEqual(['abc107']);
  });
});

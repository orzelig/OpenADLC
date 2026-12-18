import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  COOKIE_NAME_LABEL,
  SESSION_COOKIE_PREFIX,
  SESSION_LABEL,
  SIGN_IN_LABEL,
  cookieFrom,
  mint,
  sessionCookieName,
  sessionValue,
  signInToken,
  validSession,
  validSignInToken,
} from './sign-in';

const SECRET = '0123456789abcdef'.repeat(4);
const NOW = 1_800_000_000;

/**
 * The same vector `apps/cli/src/console-link.test.ts` checks against
 * node:crypto: a link the CLI prints is one the console accepts.
 */
const LINK_VECTOR = '1800003600.29a206be4ca0fa7f0bc78cd5fbe96ca5cec9bea9cf0f6cfa73744e12de5ee014';
const SESSION_VECTOR = '1802592000.269ade651bb98582fe9cab28c4d64551db597d17a2cb341f7b40708271691ece';

describe('a sign-in link', () => {
  it('is the fixed vector the CLI mints, valid for an hour', async () => {
    expect(await signInToken(SECRET, NOW)).toBe(LINK_VECTOR);
    expect(await validSignInToken(SECRET, LINK_VECTOR, NOW)).toBe(true);
    expect(await validSignInToken(SECRET, LINK_VECTOR, NOW + 3599)).toBe(true);
    expect(await validSignInToken(SECRET, LINK_VECTOR, NOW + 3600)).toBe(false);
  });

  it('is refused under another secret, edited, or malformed', async () => {
    expect(await validSignInToken('f'.repeat(64), LINK_VECTOR, NOW)).toBe(false);
    expect(await validSignInToken('', LINK_VECTOR, NOW)).toBe(false);
    // A later expiry with the old signature.
    expect(await validSignInToken(SECRET, LINK_VECTOR.replace('1800003600', '1900003600'), NOW)).toBe(false);
    for (const nonsense of ['', '1800003600', '1800003600.', 'abc.def', `${LINK_VECTOR}0`]) {
      expect(await validSignInToken(SECRET, nonsense, NOW), nonsense).toBe(false);
    }
  });

  it('is never a session, and a session is never a link', async () => {
    // Different labels: the link is in a URL and a shell's history; the cookie lasts a month.
    expect(await validSession(SECRET, LINK_VECTOR, NOW)).toBe(false);
    expect(await validSignInToken(SECRET, SESSION_VECTOR, NOW)).toBe(false);
  });
});

describe('a session', () => {
  it('lasts thirty days', async () => {
    expect(await sessionValue(SECRET, NOW)).toBe(SESSION_VECTOR);
    expect(await mint(SECRET, SESSION_LABEL, 1_802_592_000)).toBe(SESSION_VECTOR);
    expect(await validSession(SECRET, SESSION_VECTOR, NOW + 30 * 86400 - 1)).toBe(true);
    expect(await validSession(SECRET, SESSION_VECTOR, NOW + 30 * 86400)).toBe(false);
  });

  it('is signed under its own label', async () => {
    expect(SESSION_LABEL).not.toBe(SIGN_IN_LABEL);
  });
});

/** HMAC-SHA256(SECRET, COOKIE_NAME_LABEL), cut to 8 hex: the install's own cookie name. */
const NAME_VECTOR = 'openadlc_session_8133f00b';

describe('the session cookie name', () => {
  it('matches a fixed vector, and node:crypto computes the same', async () => {
    expect(await sessionCookieName(SECRET)).toBe(NAME_VECTOR);
    expect(NAME_VECTOR).toMatch(/^openadlc_session_[0-9a-f]{8}$/);
    expect(NAME_VECTOR.startsWith(SESSION_COOKIE_PREFIX)).toBe(true);
    const viaNode = createHmac('sha256', SECRET).update(COOKIE_NAME_LABEL).digest('hex').slice(0, 8);
    expect(await sessionCookieName(SECRET)).toBe(`${SESSION_COOKIE_PREFIX}${viaNode}`);
  });

  it('differs per install', async () => {
    expect(await sessionCookieName('f'.repeat(64))).not.toBe(await sessionCookieName(SECRET));
  });

  it('is an HMAC under its own label, not a bare hash of the secret', async () => {
    const bare = createHash('sha256').update(SECRET).digest('hex').slice(0, 8);
    expect(await sessionCookieName(SECRET)).not.toBe(`${SESSION_COOKIE_PREFIX}${bare}`);
    expect(new Set([COOKIE_NAME_LABEL, SIGN_IN_LABEL, SESSION_LABEL]).size).toBe(3);
  });
});

describe('the cookie header', () => {
  it('gives the one cookie asked for', () => {
    expect(cookieFrom(`theme=dark; ${NAME_VECTOR}=1.ab; other=x`, NAME_VECTOR)).toBe('1.ab');
    expect(cookieFrom(`not_${NAME_VECTOR}=1.ab`, NAME_VECTOR)).toBe('');
    expect(cookieFrom(null, NAME_VECTOR)).toBe('');
  });

  it('does not read the old openadlc_session cookie for the install name', () => {
    expect(cookieFrom('openadlc_session=1.ab', NAME_VECTOR)).toBe('');
  });
});

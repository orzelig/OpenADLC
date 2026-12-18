import { afterEach, describe, expect, it, vi } from 'vitest';
import { sessionCookieName, signInToken, validSession } from '@/lib/sign-in';
import { GET } from './route';

const SECRET = 'e'.repeat(64);

afterEach(() => {
  vi.unstubAllEnvs();
});

function signIn(query: string, headers: Record<string, string> = {}, base = 'http://127.0.0.1:47300') {
  return GET(new Request(`${base}/signin${query}`, { headers }));
}

describe('the sign-in link', () => {
  it('sets the session cookie and sends the browser to the board', async () => {
    vi.stubEnv('OPENADLC_CONSOLE_SECRET', SECRET);
    const response = await signIn(`?token=${await signInToken(SECRET)}`);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');

    const cookie = response.headers.get('set-cookie') ?? '';
    const name = await sessionCookieName(SECRET);
    expect(cookie.startsWith(`${name}=`)).toBe(true);
    const value = /^[^=]+=([^;]+)/.exec(cookie)?.[1] ?? '';
    expect(await validSession(SECRET, value)).toBe(true);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Max-Age=2592000');
    // Host-only: no Domain, so it goes back only to the host it was set on.
    expect(cookie).not.toContain('Domain=');
    // Lax, so GitHub's return from creating the app still carries it.
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    expect(cookie).not.toContain('Secure');
  });

  it('marks the cookie Secure when the request came over https', async () => {
    vi.stubEnv('OPENADLC_CONSOLE_SECRET', SECRET);
    const token = await signInToken(SECRET);
    expect((await signIn(`?token=${token}`, {}, 'https://openadlc.example')).headers.get('set-cookie')).toContain('Secure');
    expect((await signIn(`?token=${token}`, { 'x-forwarded-proto': 'https' })).headers.get('set-cookie')).toContain('Secure');
  });

  it('answers a page saying how to get a link, and no cookie, without a valid token', async () => {
    vi.stubEnv('OPENADLC_CONSOLE_SECRET', SECRET);
    const expired = await signInToken(SECRET, Math.floor(Date.now() / 1000) - 7200);
    const elsewhere = await signInToken('f'.repeat(64));
    for (const query of ['', '?token=', '?token=nonsense', `?token=${expired}`, `?token=${elsewhere}`]) {
      const response = await signIn(query);
      expect(response.status, query).toBe(200);
      expect(response.headers.get('set-cookie'), query).toBeNull();
      expect(await response.text()).toContain('openadlc console-link');
    }
  });

  it('signs nobody in when the console has no secret', async () => {
    vi.stubEnv('OPENADLC_CONSOLE_SECRET', '');
    const response = await signIn(`?token=${await signInToken('f'.repeat(64))}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('is named for this install, not openadlc_session', async () => {
    vi.stubEnv('OPENADLC_CONSOLE_SECRET', SECRET);
    const cookie = (await signIn(`?token=${await signInToken(SECRET)}`)).headers.get('set-cookie') ?? '';
    expect(cookie).toMatch(/^openadlc_session_[0-9a-f]{8}=/);
    expect(cookie.startsWith('openadlc_session=')).toBe(false);
  });
});

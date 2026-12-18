import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as signInGET } from './app/signin/route';
import { sessionCookieName, sessionValue, signInToken } from './lib/sign-in';
import { middleware, middlewareCovers, PUBLIC_ASSETS } from './middleware';

/**
 * A local console serves nothing but `/signin` to a browser that has not
 * signed in. Its server holds the secret the bridge serves `/v1` for, so
 * before this a host on the LAN, or a task's container, was an admin through
 * it: `POST /api/backup` from 192.168.1.50 passed.
 */
const SECRET = 'e'.repeat(64);

beforeEach(() => {
  vi.stubEnv('OPENADLC_CONSOLE_SECRET', SECRET);
  vi.stubEnv('OPENADLC_IDENTITY_MODE_EXPECTED', '');
  vi.stubEnv('OPENADLC_ALLOWED_HOSTS', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function at(path: string, init: { method?: string; host?: string; cookie?: string } = {}) {
  const host = init.host ?? '127.0.0.1:47300';
  const headers: Record<string, string> = { host };
  if (init.cookie !== undefined) headers.cookie = init.cookie;
  return middleware(
    new Request(`http://${host}${path}`, { method: init.method ?? 'GET', headers, body: init.method === 'POST' ? '{}' : undefined }),
  );
}

describe('a browser that has not signed in', () => {
  it('gets 401 on every page and every /api route, from any address', async () => {
    for (const host of ['127.0.0.1:47300', '192.168.1.50:47300', 'host.docker.internal:47300', '172.17.0.1:47300']) {
      for (const [method, path] of [['GET', '/'], ['POST', '/board'], ['POST', '/api/backup'], ['GET', '/api/engines']] as const) {
        const refused = await at(path, { method, host });
        expect(refused?.status, `${method} ${host}${path}`).toBe(401);
      }
    }
  });

  it('is told how to sign in: JSON for /api, text for a page', async () => {
    const api = await at('/api/backup', { method: 'POST' });
    expect(api?.headers.get('content-type')).toContain('application/json');
    expect(((await api?.json()) as { error: string }).error).toContain('openadlc console-link');

    const page = await at('/');
    expect(page?.headers.get('content-type')).toContain('text/plain');
    expect(await page?.text()).toContain('openadlc console-link');
  });

  it('is refused with a sign-in link in place of a session, or a session from another install', async () => {
    const name = await sessionCookieName(SECRET);
    expect((await at('/', { cookie: `${name}=${await signInToken(SECRET)}` }))?.status).toBe(401);
    expect((await at('/', { cookie: `${name}=${await sessionValue('f'.repeat(64))}` }))?.status).toBe(401);
    expect((await at('/', { cookie: `${name}=` }))?.status).toBe(401);
  });

  it('is refused holding only the old openadlc_session cookie, even one this install signed', async () => {
    const cookie = `openadlc_session=${await sessionValue(SECRET)}`;
    for (const [method, path] of [['GET', '/'], ['POST', '/api/backup']] as const) {
      const refused = await at(path, { method, cookie });
      expect(refused?.status, path).toBe(401);
      const said = path.startsWith('/api/') ? ((await refused?.json()) as { error: string }).error : await refused?.text();
      expect(said).toContain('openadlc console-link');
    }
    expect(await at('/signin', { cookie })).toBeUndefined();
    expect((await signInGET(new Request('http://127.0.0.1:47300/signin', { headers: { cookie } }))).status).toBe(200);
  });

  it('can still reach /signin', async () => {
    expect(await at('/signin')).toBeUndefined();
    expect(await at('/signin?token=nonsense')).toBeUndefined();
  });

  it('still gets 421 first, under a name the console is not served under', async () => {
    expect((await at('/', { host: 'attacker.example:47300' }))?.status).toBe(421);
  });

  it('logs a refused name once, quoted, with the setting that admits it, and keeps the 421 empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const refused = await at('/', { host: 'mybox.lan:47300' });
      await at('/board', { host: 'mybox.lan:47300' });
      expect(refused?.status).toBe(421);
      expect(await refused?.text()).toBe('');
      const said = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('mybox.lan'));
      expect(said).toEqual([expect.stringContaining('[console] refusing requests for Host "mybox.lan:47300"')]);
      expect(said[0]).toContain('"allowedHosts" in install.json (OPENADLC_ALLOWED_HOSTS)');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('paths the matcher must still sign in', () => {
  it('covers a path that only starts like a static file', () => {
    for (const path of ['/', '/board', '/api/backup', '/favicon.ico/x', '/faviconXico', '/_next/staticX', '/_next/image/foo', '/_next/static']) {
      expect(middlewareCovers(path), path).toBe(true);
    }
    for (const path of ['/favicon.ico', '/_next/image', '/_next/static/chunks/app.js']) {
      expect(middlewareCovers(path), path).toBe(false);
    }
  });

  it('still requires a session on the paths that used to skip the middleware', async () => {
    for (const path of ['/faviconXico', '/_next/staticX', '/favicon.ico/x', '/_next/static']) {
      expect(middlewareCovers(path), path).toBe(true);
      expect((await at(path, { method: 'POST' }))?.status, path).toBe(401);
    }
  });
});

describe('what installs the console as an app', () => {
  it('is read without a session: the phone fetches its icons on its own', async () => {
    for (const path of PUBLIC_ASSETS) {
      expect(await at(path), path).toBeUndefined();
      expect(await at(path, { method: 'HEAD' }), path).toBeUndefined();
      expect(existsSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', path)), path).toBe(true);
    }
  });

  it('is not a way past the sign-in: a post there, or a path only like it, still needs one', async () => {
    expect((await at('/sw.js', { method: 'POST' }))?.status).toBe(401);
    expect((await at('/manifest.webmanifest', { method: 'POST' }))?.status).toBe(401);
    for (const path of ['/sw.jsx', '/icons/', '/icons/other.png', '/icons/icon-192.png/x', '/sw.js/']) expect((await at(path))?.status, path).toBe(401);
  });

  it('still gets 421 under a name the console is not served under', async () => {
    expect((await at('/sw.js', { host: 'attacker.example:47300' }))?.status).toBe(421);
  });
});

describe('a browser that has signed in', () => {
  it('is served every page and /api route', async () => {
    const cookie = `theme=dark; ${await sessionCookieName(SECRET)}=${await sessionValue(SECRET)}`;
    expect(await at('/', { cookie })).toBeUndefined();
    expect(await at('/api/backup', { method: 'POST', cookie })).toBeUndefined();
  });
});

describe('two installs on one host', () => {
  /**
   * Browsers keep cookies by host name and ignore the port. Both consoles
   * once set `openadlc_session`, so signing in to the second replaced the
   * first's cookie with one the first refused.
   */
  it('keep separate sessions in one cookie jar for 127.0.0.1', async () => {
    const consoles = [
      { secret: 'a'.repeat(64), host: '127.0.0.1:47300' },
      { secret: 'b'.repeat(64), host: '127.0.0.1:48300' },
    ];
    const jar = new Map<string, string>();
    for (const { secret, host } of consoles) {
      vi.stubEnv('OPENADLC_CONSOLE_SECRET', secret);
      const response = await signInGET(new Request(`http://${host}/signin?token=${await signInToken(secret)}`, { headers: { host } }));
      expect(response.status, host).toBe(303);
      const [pair = ''] = (response.headers.get('set-cookie') ?? '').split(';');
      const split = pair.indexOf('=');
      jar.set(pair.slice(0, split), pair.slice(split + 1));
    }
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
    for (const { secret, host } of consoles) {
      vi.stubEnv('OPENADLC_CONSOLE_SECRET', secret);
      expect(await at('/', { host, cookie }), host).toBeUndefined();
    }
  });
});

describe('a console with nothing to check against', () => {
  it('answers 503 on every path when it was started without its secret', async () => {
    vi.stubEnv('OPENADLC_CONSOLE_SECRET', '');
    for (const path of ['/', '/signin', '/api/backup']) {
      const refused = await at(path);
      expect(refused?.status, path).toBe(503);
      const said = path.startsWith('/api/') ? ((await refused?.json()) as { error: string }).error : await refused?.text();
      expect(said).toContain('without its secret');
    }
  });

  it('leaves signing in to IAP behind it', async () => {
    vi.stubEnv('OPENADLC_IDENTITY_MODE_EXPECTED', 'iap');
    vi.stubEnv('OPENADLC_CONSOLE_SECRET', '');
    expect(await at('/')).toBeUndefined();
    expect(await at('/api/engines')).toBeUndefined();
  });
});

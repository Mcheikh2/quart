import { describe, expect, it, vi } from 'vitest';

vi.mock('@/server/web-session', () => ({ getWebViewer: async () => null }));

import { POST } from '../src/app/api/locale/route';

function post(headers: Record<string, string>) {
  const body = new URLSearchParams({ locale: 'fr' });
  return POST(
    new Request('http://localhost:3017/api/locale', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body,
    }),
  );
}

describe('POST /api/locale origin handling', () => {
  it('refuses the opaque "null" origin without Sec-Fetch-Site', async () => {
    expect((await post({ origin: 'null' })).status).toBe(403);
  });

  it('accepts "null" when Sec-Fetch-Site is same-origin', async () => {
    const res = await post({ origin: 'null', 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie')).toContain('quart_locale=fr');
  });

  it('refuses "null" when Sec-Fetch-Site is cross-site', async () => {
    expect((await post({ origin: 'null', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  });

  it('refuses a foreign origin', async () => {
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
  });

  it('refuses an unparseable origin instead of crashing', async () => {
    expect((await post({ origin: 'not a url' })).status).toBe(403);
  });

  it('accepts the same origin and returns to the invite page the form was on', async () => {
    const res = await post({
      origin: 'http://localhost:3017',
      referer: 'http://localhost:3017/invite/abc-DEF_123',
    });
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get('location')!).pathname).toBe('/invite/abc-DEF_123');
  });
});

describe('POST /api/locale return path', () => {
  it('never sends anyone off-site, even from a same-host path that starts with //', async () => {
    for (const path of ['//evil.example/x', '///evil.example/x?y=1', '/\evil.example/x']) {
      const res = await post({ origin: 'http://localhost:3017', referer: `http://localhost:3017${path}` });
      expect(res.status, path).toBe(303);
      const location = new URL(res.headers.get('location')!);
      expect(location.host, path).toBe('localhost:3017');
      expect(location.pathname, path).toBe('/evil.example/x');
    }
  });
});

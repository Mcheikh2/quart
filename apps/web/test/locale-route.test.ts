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
  it('accepts the opaque "null" origin sent from no-referrer pages (the invite page)', async () => {
    const res = await post({ origin: 'null' });
    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie')).toContain('quart_locale=fr');
  });

  it('still rejects a different origin', async () => {
    const res = await post({ origin: 'https://evil.example' });
    expect(res.status).toBe(403);
  });
});

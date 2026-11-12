/**
 * The strict, nonce-based Content-Security-Policy (Plan 3C Task 3, spec §5.3): on every response
 * the request proxy lets through, with a new nonce each time, handed on to the page for Next's
 * scripts and Clerk's provider. Live mode allows exactly the Clerk hosts the spec lists; fake mode
 * none of them.
 */
import { NextRequest, type NextFetchEvent } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Live mode runs the proxy through clerkMiddleware: here a stand-in that just calls Quart's handler,
// so the suite never loads Clerk (and never calls it).
const clerkMiddleware = vi.hoisted(() =>
  vi.fn((handler: (auth: unknown, req: unknown, event: unknown) => unknown) => (req: unknown, event: unknown) =>
    handler({}, req, event),
  ),
);
vi.mock('@clerk/nextjs/server', () => ({ clerkMiddleware }));

import proxy from '@/proxy';
import {
  CLERK_BOT_CHECK,
  CLERK_IMAGES,
  CLERK_PROTECT,
  CLERK_TELEMETRY,
  contentSecurityPolicy,
  cspDirectives,
  frontendApiFromPublishableKey,
} from '@/server/csp';

const FAPI = 'quart-dev-42.clerk.accounts.dev';
const PK = `pk_test_${btoa(`${FAPI}$`)}`;
const event = {} as NextFetchEvent;

afterEach(() => vi.unstubAllEnvs());

const request = (path = '/today') => new NextRequest(`http://127.0.0.1:3200${path}`, { headers: { host: '127.0.0.1:3200' } });

/** The policy as directive → sources. */
function parse(policy: string): Map<string, string[]> {
  return new Map(
    policy
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean)
      .map((d) => {
        const [name, ...values] = d.split(/\s+/);
        return [name!, values] as [string, string[]];
      }),
  );
}

/** Every host source in a policy (anything with a scheme), whatever the directive. */
const hosts = (policy: string) => [...new Set(policy.split(/[\s;]+/).filter((v) => /^https?:\/\//.test(v)))].sort();

/** What the proxy hands on to the page in the request's own headers (Next's override headers). */
const passedOn = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);

describe('the Content-Security-Policy', () => {
  it('CSP header has a per-request nonce and allows only the listed Clerk hosts', async () => {
    // live mode: the instance's keys, no fake
    vi.stubEnv('QUART_FAKE_CLERK', '');
    vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', PK);
    vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_placeholder');
    const a = (await proxy(request(), event))!;
    const b = (await proxy(request('/login'), event))!;
    expect(clerkMiddleware).toHaveBeenCalled();
    const policyA = a.headers.get('content-security-policy')!;
    const policyB = b.headers.get('content-security-policy')!;

    // a nonce per request, in script-src, handed on to the page (Next reads the request's policy,
    // Clerk's provider reads x-nonce)
    const nonceA = /'nonce-([^']+)'/.exec(policyA)?.[1];
    const nonceB = /'nonce-([^']+)'/.exec(policyB)?.[1];
    expect(nonceA).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonceB).toBeTruthy();
    expect(nonceA).not.toBe(nonceB);
    expect(passedOn(a, 'x-nonce')).toBe(nonceA);
    expect(passedOn(a, 'content-security-policy')).toBe(policyA);
    expect(a.headers.get('x-middleware-next')).toBe('1');

    // exactly the hosts the spec lists, each where Clerk's guide puts it
    expect(hosts(policyA)).toEqual(
      [`https://${FAPI}`, CLERK_BOT_CHECK, CLERK_PROTECT, `${CLERK_PROTECT}:*`, CLERK_IMAGES, CLERK_TELEMETRY].sort(),
    );
    const d = parse(policyA);
    expect(d.get('script-src')).toEqual(["'self'", `'nonce-${nonceA}'`, "'strict-dynamic'", `https://${FAPI}`, CLERK_BOT_CHECK, CLERK_PROTECT]);
    expect(d.get('connect-src')).toEqual(["'self'", `https://${FAPI}`, `${CLERK_PROTECT}:*`, CLERK_TELEMETRY]);
    expect(d.get('img-src')).toEqual(["'self'", 'data:', 'blob:', CLERK_IMAGES]);
    expect(d.get('worker-src')).toEqual(["'self'", 'blob:']);
    expect(d.get('frame-src')).toEqual([CLERK_BOT_CHECK, CLERK_PROTECT]);
    expect(d.get('frame-ancestors')).toEqual(["'none'"]);
    expect(d.get('object-src')).toEqual(["'none'"]);
    expect(d.get('base-uri')).toEqual(["'self'"]);
    expect(d.get('form-action')).toEqual(["'self'"]);
    // no inline script and no eval outside development, no wildcard scheme sources
    expect(d.get('script-src')).not.toContain("'unsafe-inline'");
    expect(policyA).not.toContain("'unsafe-eval'");
    expect(policyA).not.toMatch(/(^|\s)(https?:|\*)(\s|;|$)/);
  });

  it("fake mode allows 'self' and the nonce only: no Clerk host at all", async () => {
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', PK);
    const res = (await proxy(request(), event))!;
    const policy = res.headers.get('content-security-policy')!;
    expect(hosts(policy)).toEqual([]);
    const d = parse(policy);
    const nonce = /'nonce-([^']+)'/.exec(policy)![1];
    expect(d.get('script-src')).toEqual(["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]);
    expect(d.get('connect-src')).toEqual(["'self'"]);
    expect(d.get('frame-src')).toEqual(["'none'"]);
    expect(d.get('worker-src')).toEqual(["'self'"]);
    expect(passedOn(res, 'x-nonce')).toBe(nonce);
    // still loopback only
    const remote = await proxy(new NextRequest('http://192.168.1.9:3200/today', { headers: { host: '192.168.1.9:3200' } }), event);
    expect(remote?.status).toBe(403);
  });

  it("development adds 'unsafe-eval' for React's dev build, and nothing else", () => {
    const base = { nonce: 'n0nce', mode: 'fake' as const, frontendApi: null };
    const prod = contentSecurityPolicy({ ...base, dev: false });
    const dev = contentSecurityPolicy({ ...base, dev: true });
    expect(dev).toBe(prod.replace("'strict-dynamic'", "'strict-dynamic' 'unsafe-eval'"));
  });

  it('the seller area is never framed: frame-ancestors none on every page', () => {
    for (const mode of ['fake', 'live'] as const) {
      const d = new Map(cspDirectives({ nonce: 'x', mode, frontendApi: FAPI, dev: false }));
      expect(d.get('frame-ancestors')).toEqual(["'none'"]);
    }
  });

  it('takes the Frontend API host from the publishable key, and nothing else from it', () => {
    expect(frontendApiFromPublishableKey(PK)).toBe(FAPI);
    expect(frontendApiFromPublishableKey(`pk_live_${btoa('clerk.quart.app$')}`)).toBe('clerk.quart.app');
    for (const bad of [
      undefined,
      '',
      'sk_test_abc',
      `pk_test_${btoa(FAPI)}`, // no trailing $
      `pk_test_${btoa("evil.example; script-src *$")}`,
      `pk_test_${btoa("evil.example 'unsafe-inline'$")}`,
      `pk_test_${btoa('https://evil.example$')}`,
      'pk_test_!!!',
    ]) {
      expect(frontendApiFromPublishableKey(bad), String(bad)).toBeNull();
    }
    // without a usable key, live mode lists no Frontend API at all rather than a broken source
    const d = new Map(cspDirectives({ nonce: 'x', mode: 'live', frontendApi: null, dev: false }));
    expect(d.get('connect-src')).toEqual(["'self'", `${CLERK_PROTECT}:*`, CLERK_TELEMETRY]);
  });
});

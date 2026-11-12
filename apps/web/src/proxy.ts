import { NextResponse, type NextFetchEvent, type NextMiddleware, type NextRequest } from 'next/server';
import { clerkMode } from '@/server/env';
import { isLoopbackHost } from '@/server/loopback';

/**
 * Next 16's request proxy (the former middleware). With the real Clerk it runs `clerkMiddleware`,
 * which `auth()` needs on every request it reads. It protects nothing by itself: each page and
 * action checks its viewer (`requireWebViewer`, `requireAdmin`). In fake mode (`QUART_FAKE_CLERK=1`,
 * development only) Clerk is skipped altogether, and only loopback hosts are answered (403 for
 * anyone else); `clerkMode()` throws first in production when fake mode is on or a key is
 * missing, so every request fails rather than run half-configured.
 *
 * Clerk's code is imported on the first request that needs it, so fake mode never loads it.
 */
let clerk: Promise<NextMiddleware> | undefined;

export default async function proxy(req: NextRequest, event: NextFetchEvent) {
  if (clerkMode() === 'fake') {
    // Fake sessions are forgeable: fake mode answers this machine only. The Host header alone, never
    // nextUrl (Next builds it from its own hostname, so a request with no Host would look local) and
    // never X-Forwarded-Host. A client can still claim Host: localhost, which is why fake mode runs
    // bound to loopback (next dev -H 127.0.0.1): that is the real guard.
    if (!isLoopbackHost(req.headers.get('host'))) {
      return new NextResponse('Fake Clerk mode answers loopback requests only.', { status: 403 });
    }
    return NextResponse.next();
  }
  clerk ??= import('@clerk/nextjs/server').then(({ clerkMiddleware }) => clerkMiddleware());
  return (await clerk)(req, event);
}

/**
 * Every page and route but Next's internals, static files, and the device API (`/api/v1/*`): the
 * desktop sends its device key there as a bearer token, which Clerk must not take for its own, and
 * nothing there reads a Clerk session (the device-key exchange verifies its Clerk token itself).
 */
export const config = {
  matcher: [
    '/((?!_next|api/v1/|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
  ],
};

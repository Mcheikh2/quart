import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { decodeFakeSession, encodeFakeSession, FAKE_SESSION_COOKIE, fakeModeClerk } from '@/server/auth/clerk-fake';
import { normalizeEmail } from '@/server/auth/sessions';
import { createFakeFlows, fakeFlowsAllowed, type FakeFlows } from '@/server/auth/fake-flows';
import { getDb } from '@/server/db/client';
import { users } from '@/server/db/schema';
import { sendMail } from '@/server/mailer';

/**
 * `POST /api/dev/fake-clerk`: fake mode's stand-in for Clerk's Frontend API (Plan 3C Task 3), so
 * the sign-in screens run end to end without keys. `clerk-flows.ts` calls it in fake mode; in live
 * mode the browser talks to Clerk itself and this route is never used.
 *
 * It answers ONLY in development (`NODE_ENV=development`, which the production build inlines, so
 * there it is dead code), with `QUART_FAKE_CLERK=1`, on a loopback host (the proxy already refuses
 * others in fake mode). Anything else gets a plain 404, as if the route did not exist.
 *
 * Its session is fake mode's `quart_fake_clerk` cookie; the attempts in progress are keyed by a
 * second cookie, `quart_fake_client` (Clerk's own client cookie plays that part).
 */
const CLIENT_COOKIE = 'quart_fake_client';

declare global {
  var __quartFakeFlows: FakeFlows | undefined;
}

function flows(): FakeFlows {
  globalThis.__quartFakeFlows ??= createFakeFlows({
    fake: fakeModeClerk(),
    now: () => new Date(),
    quartUser: async (email) => {
      const [row] = await (await getDb())
        .select({ clerkUserId: users.clerkUserId })
        .from(users)
        .where(eq(users.email, normalizeEmail(email)))
        .limit(1);
      return row ?? null;
    },
    sendCode: async (to, code, purpose) => {
      console.log(`[fake-clerk] ${purpose} code for ${to}: ${code}`);
      await sendMail({
        to,
        subject: `Quart (fake Clerk): ${code}`,
        text: `Votre code / Your code: ${code}\n(${purpose}, fake Clerk, valid 10 minutes)`,
      });
    },
    totpEmails: () => (process.env.QUART_FAKE_CLERK_TOTP ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  });
  return globalThis.__quartFakeFlows;
}

const COOKIE = { httpOnly: true, sameSite: 'lax' as const, path: '/' };

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!fakeFlowsAllowed(req)) return new NextResponse('Not found', { status: 404 });

  const input = await req.json().catch(() => null);
  const clientId = req.cookies.get(CLIENT_COOKIE)?.value || randomBytes(18).toString('base64url');
  // the session of this browser, unless it has ended (signed out, or by a reset elsewhere)
  const cookie = decodeFakeSession(req.cookies.get(FAKE_SESSION_COOKIE)?.value);
  const current = cookie && !fakeModeClerk().isEnded(cookie.sessionId) ? cookie : null;
  const reply = await flows().handle(clientId, input, current);

  const res = NextResponse.json(reply.body);
  res.cookies.set(CLIENT_COOKIE, clientId, COOKIE);
  if (reply.session) res.cookies.set(FAKE_SESSION_COOKIE, encodeFakeSession(reply.session), COOKIE);
  if (reply.signOut) res.cookies.delete(FAKE_SESSION_COOKIE);
  return res;
}

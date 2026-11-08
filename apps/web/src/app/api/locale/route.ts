import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { getDb } from '@/server/db/client';
import { users } from '@/server/db/schema';
import { isLocale, LOCALE_COOKIE } from '@/server/locale';
import { getWebViewer } from '@/server/web-session';

const YEAR_S = 365 * 86_400;

/** Where a form post came from, as a same-site path (never an absolute URL). */
function backPath(req: Request): string {
  try {
    const ref = new URL(req.headers.get('referer') ?? '');
    if (ref.host === new URL(req.url).host) return `${ref.pathname}${ref.search}`;
  } catch {
    // no usable referer
  }
  return '/';
}

/**
 * POST { locale } (JSON or form): sets the quart_locale cookie for logged-out pages and, when
 * logged in, also saves it on the user.
 */
export async function POST(req: Request) {
  // Pages with Referrer-Policy: no-referrer (the invite page) post with the literal Origin "null".
  const origin = req.headers.get('origin');
  if (origin && origin !== 'null' && new URL(origin).host !== new URL(req.url).host) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  const isForm = !(req.headers.get('content-type') ?? '').includes('application/json');
  let locale: unknown;
  try {
    locale = isForm ? (await req.formData()).get('locale') : ((await req.json()) as { locale?: unknown }).locale;
  } catch {
    locale = undefined;
  }
  if (!isLocale(locale)) return NextResponse.json({ error: 'validation' }, { status: 422 });

  const viewer = await getWebViewer();
  if (viewer) {
    await (await getDb()).update(users).set({ locale }).where(eq(users.id, viewer.userId));
  }

  const res = isForm
    ? NextResponse.redirect(new URL(backPath(req), req.url), 303)
    : NextResponse.json({ ok: true, locale });
  res.cookies.set(LOCALE_COOKIE, locale, {
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: YEAR_S,
  });
  return res;
}

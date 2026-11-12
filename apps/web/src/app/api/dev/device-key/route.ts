import { eq } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { deviceInfoSchema, type DeviceLoginResponse } from '@quart/shared';
import { normalizeEmail } from '@/server/auth/sessions';
import { fakeFlowsAllowed } from '@/server/auth/fake-flows';
import { getDb } from '@/server/db/client';
import { users } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { apiRoute, readJson } from '@/server/http';
import { issueDeviceKey } from '@/server/tracking';

/**
 * `POST /api/dev/device-key` `{ email, deviceName, platform }` → `{ token, me }`: a device key for
 * the Quart user with that address, with no password and no Clerk token, so `simulate:device` can
 * play the desktop without keys (spec §5.2). The device rules still apply (`issueDeviceKey`: an
 * unknown address, a deactivated member or a seller is 401 `unauthorized`; a suspended company
 * 403 `company_suspended`; the device fields 422 `validation`).
 *
 * It answers ONLY where `/api/dev/fake-clerk` does, through the same gate: `NODE_ENV=development`
 * (which the production build inlines, so there it is dead code), `QUART_FAKE_CLERK=1`, and a
 * loopback `Host` (the proxy already refuses others in fake mode). Anything else gets the same
 * plain 404, as if the route did not exist.
 */
const devDeviceKeySchema = z.object({ email: z.string().trim().min(3).max(320) }).and(deviceInfoSchema);

const issue = apiRoute(async (req) => {
  const { email, deviceName, platform } = await readJson(req, devDeviceKeySchema);
  const db = await getDb();
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, normalizeEmail(email))).limit(1);
  if (!user) throw new AppError('unauthorized', 401);
  const body: DeviceLoginResponse = await issueDeviceKey(db, user.id, { deviceName, platform }, new Date());
  return Response.json(body);
});

export async function POST(req: NextRequest): Promise<Response> {
  if (!fakeFlowsAllowed(req)) return new NextResponse('Not found', { status: 404 });
  return issue(req);
}

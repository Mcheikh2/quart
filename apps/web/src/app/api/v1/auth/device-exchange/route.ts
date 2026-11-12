import { deviceExchangeSchema, type DeviceLoginResponse } from '@quart/shared';
import { getDb } from '@/server/db/client';
import { apiRoute, readJson } from '@/server/http';
import { deviceExchange } from '@/server/tracking';

/**
 * The desktop's sign-in: a Clerk session token from its sign-in window, traded for a Quart device
 * key and `me` (`DeviceExchangeRequest` in `@quart/shared` lists the errors). The request proxy
 * leaves `/api/v1` alone, so Clerk's middleware never reads this token: `deviceExchange` verifies
 * it itself, for the desktop's origin only.
 */
export const POST = apiRoute(async (req) => {
  const input = await readJson(req, deviceExchangeSchema);
  const body: DeviceLoginResponse = await deviceExchange(await getDb(), input, new Date());
  return Response.json(body);
});

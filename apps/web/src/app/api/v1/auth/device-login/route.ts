import { deviceLoginSchema, type DeviceLoginResponse } from '@quart/shared';
import { getDb } from '@/server/db/client';
import { apiRoute, readJson } from '@/server/http';
import { deviceLogin } from '@/server/tracking';

/** Signs a desktop app or extension in: `{ token, me }`, or 401 for any bad credentials. */
export const POST = apiRoute(async (req) => {
  const input = await readJson(req, deviceLoginSchema);
  const body: DeviceLoginResponse = await deviceLogin(await getDb(), input, new Date());
  return Response.json(body);
});

import { deviceCodeSchema, type DeviceLoginResponse } from '@quart/shared';
import { getDb } from '@/server/db/client';
import { exchangeDeviceCode } from '@/server/device-codes';
import { apiRoute, readJson } from '@/server/http';

/**
 * The desktop's sign-in through the browser: the single-use code `/connect` handed over, with the
 * app's own secret, for a Quart device key and `me` (`DeviceCodeRequest` in `@quart/shared` lists
 * the errors).
 */
export const POST = apiRoute(async (req) => {
  const input = await readJson(req, deviceCodeSchema);
  const body: DeviceLoginResponse = await exchangeDeviceCode(await getDb(), input, new Date());
  return Response.json(body);
});

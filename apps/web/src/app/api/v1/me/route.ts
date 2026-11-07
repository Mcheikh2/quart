import type { MeResponse } from '@quart/shared';
import { withDevice } from '@/server/http';
import { getMe } from '@/server/tracking';

export const GET = withDevice(async (_req, viewer, db) => {
  const body: MeResponse = await getMe(db, viewer);
  return Response.json(body);
});

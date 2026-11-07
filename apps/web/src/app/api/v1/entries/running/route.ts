import type { RunningEntryResponse } from '@quart/shared';
import { withDevice } from '@/server/http';
import { getRunningEntry } from '@/server/tracking';

export const GET = withDevice(async (_req, viewer, db) => {
  const body: RunningEntryResponse = { entry: await getRunningEntry(db, viewer) };
  return Response.json(body);
});

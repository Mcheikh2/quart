import type { OwnSummary } from '@quart/shared';
import { withDevice } from '@/server/http';
import { getOwnSummary } from '@/server/screenshots';

/** The person's own totals for the current work day and ISO week. */
export const GET = withDevice(async (_req, viewer, db) => {
  const body: OwnSummary = await getOwnSummary(db, viewer, new Date());
  return Response.json(body);
});

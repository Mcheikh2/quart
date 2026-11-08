import type { ScreenshotDeleteResponse } from '@quart/shared';
import { withDevice } from '@/server/http';
import { deleteOwnScreenshot } from '@/server/screenshots';

type Ctx = { params: Promise<{ id: string }> };

/** Deletes the person's own screenshot and removes its 10-minute slot from their time. */
export const DELETE = withDevice<Ctx>(async (_req, viewer, db, { params }) => {
  const { id } = await params;
  const body: ScreenshotDeleteResponse = await deleteOwnScreenshot(db, viewer, id, new Date());
  return Response.json(body);
});

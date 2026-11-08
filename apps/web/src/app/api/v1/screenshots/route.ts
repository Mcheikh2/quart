import { screenshotRegisterSchema, type ScreenshotDto } from '@quart/shared';
import { readJson, withDevice } from '@/server/http';
import { currentWorkDay, listOwnScreenshots, registerScreenshot } from '@/server/screenshots';

/** Step 3 of a screenshot upload: registers it once both objects are stored. Safe to retry. */
export const POST = withDevice(async (req, viewer, db) => {
  const input = await readJson(req, screenshotRegisterSchema);
  const body: ScreenshotDto = await registerScreenshot(db, viewer, input, new Date());
  return Response.json(body);
});

/** The person's own screenshots of a work day: `?day=YYYY-MM-DD`, default the current work day. */
export const GET = withDevice(async (req, viewer, db) => {
  const now = new Date();
  const day = new URL(req.url).searchParams.get('day') ?? (await currentWorkDay(db, viewer, now));
  const body: ScreenshotDto[] = await listOwnScreenshots(db, viewer, day, now);
  return Response.json(body);
});

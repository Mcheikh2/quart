import { screenshotUploadSchema, type ScreenshotUploadResponse } from '@quart/shared';
import { readJson, withDevice } from '@/server/http';
import { requestScreenshotUpload } from '@/server/screenshots';

/** Step 1 of a screenshot upload: signed links for the image and its thumbnail. */
export const POST = withDevice(async (req, viewer, db) => {
  const input = await readJson(req, screenshotUploadSchema);
  const body: ScreenshotUploadResponse = await requestScreenshotUpload(db, viewer, input, new Date());
  return Response.json(body);
});

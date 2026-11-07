import { blocksUploadSchema, type BlocksUploadResponse } from '@quart/shared';
import { readJson, withDevice } from '@/server/http';
import { recordBlocks } from '@/server/tracking';

/** Uploads up to 50 finished 10-minute blocks, all or none. Safe to retry. */
export const POST = withDevice(async (req, viewer, db) => {
  const { blocks } = await readJson(req, blocksUploadSchema);
  const body: BlocksUploadResponse = await recordBlocks(db, viewer, blocks, new Date());
  return Response.json(body);
});

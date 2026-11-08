import { blocksUploadSchema, type BlocksUploadResponse } from '@quart/shared';
import { readJson, withDevice } from '@/server/http';
import { recordBlocks } from '@/server/tracking';

/**
 * Uploads up to 50 finished 10-minute blocks. Every valid block is stored and each rejected one
 * named by its index (see BlocksUploadResponse); only a body that fails the schema is 422 whole.
 * Safe to retry.
 */
export const POST = withDevice(async (req, viewer, db) => {
  const { blocks } = await readJson(req, blocksUploadSchema);
  const body: BlocksUploadResponse = await recordBlocks(db, viewer, blocks, new Date());
  return Response.json(body);
});

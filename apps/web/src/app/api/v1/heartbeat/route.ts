import { heartbeatSchema } from '@quart/shared';
import { readJson, withDevice } from '@/server/http';
import { heartbeat } from '@/server/tracking';

export const POST = withDevice(async (req, viewer, db) => {
  const { platform } = await readJson(req, heartbeatSchema);
  await heartbeat(db, viewer, platform, new Date());
  return Response.json({ ok: true });
});

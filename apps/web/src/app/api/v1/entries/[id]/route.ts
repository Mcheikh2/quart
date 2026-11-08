import { entryUpsertSchema, type EntryDto } from '@quart/shared';
import { readJson, withDevice } from '@/server/http';
import { getEntry, upsertEntry } from '@/server/tracking';

type Ctx = { params: Promise<{ id: string }> };

/** The entry as stored, e.g. its end after another device closed it. Someone else's is 404. */
export const GET = withDevice<Ctx>(async (_req, viewer, db, { params }) => {
  const { id } = await params;
  const body: EntryDto = await getEntry(db, viewer, id);
  return Response.json(body);
});

/** Starts, updates or stops the entry with this client-generated id. Safe to retry. */
export const PUT = withDevice<Ctx>(async (req, viewer, db, { params }) => {
  const { id } = await params;
  const input = await readJson(req, entryUpsertSchema);
  const body: EntryDto = await upsertEntry(db, viewer, id, input, new Date());
  return Response.json(body);
});

import { entryUpsertSchema, type EntryDto } from '@quart/shared';
import { readJson, withDevice } from '@/server/http';
import { upsertEntry } from '@/server/tracking';

/** Starts, updates or stops the entry with this client-generated id. Safe to retry. */
export const PUT = withDevice<{ params: Promise<{ id: string }> }>(
  async (req, viewer, db, { params }) => {
    const { id } = await params;
    const input = await readJson(req, entryUpsertSchema);
    const body: EntryDto = await upsertEntry(db, viewer, id, input, new Date());
    return Response.json(body);
  },
);

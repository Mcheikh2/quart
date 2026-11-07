import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type Db } from '@/server/db/client';
import { createInvite, listPendingInvites } from '@/server/invites';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

describe('listPendingInvites', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  it('lists unexpired, unaccepted invites newest first; people.manage only', async () => {
    const company = await insertCompany(db);
    const other = await insertCompany(db, { name: 'Other' });
    const mk = async (c: { id: string }, role: 'owner' | 'manager') =>
      viewerFor(await insertMembership(db, c.id, (await insertUser(db)).id, role));
    const owner = await mk(company, 'owner');
    const otherOwner = await mk(other, 'owner');
    const manager = await mk(company, 'manager');
    const now = new Date();
    const ago = (ms: number) => new Date(now.getTime() - ms);
    await createInvite(db, owner, { email: 'a@x.test', role: 'employee', now: ago(1000) });
    await createInvite(db, owner, { email: 'b@x.test', role: 'admin', now });
    await createInvite(db, owner, { email: 'old@x.test', role: 'employee', now: ago(30 * 86_400_000) });
    await createInvite(db, otherOwner, { email: 'z@x.test', role: 'employee', now });
    const list = await listPendingInvites(db, owner, now);
    expect(list.map((i) => i.email)).toEqual(['b@x.test', 'a@x.test']);
    expect(list[0]).toMatchObject({ role: 'admin' });
    await expect(listPendingInvites(db, manager, now)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

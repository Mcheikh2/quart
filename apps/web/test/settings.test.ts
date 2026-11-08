import { eq, sql } from 'drizzle-orm';
import type { Schedule } from '@quart/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type Db } from '@/server/db/client';
import { auditLog, companies, schedules } from '@/server/db/schema';
import {
  getCompanySchedule,
  getCompanySettings,
  saveCompanySettings,
  setCompanySchedule,
  updateCompanySettings,
} from '@/server/settings';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ code });
}

describe('company settings', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  async function world() {
    const company = await insertCompany(db);
    const mk = async (role: 'owner' | 'admin' | 'manager' | 'employee') =>
      viewerFor(await insertMembership(db, company.id, (await insertUser(db)).id, role));
    return {
      company,
      owner: await mk('owner'),
      admin: await mk('admin'),
      manager: await mk('manager'),
    };
  }

  it('invalid timezone -> validation', async () => {
    const { owner } = await world();
    await expectCode(updateCompanySettings(db, owner, { timezone: 'Mars/Olympus' }), 'validation');
  });

  it('screenshotsPer10Min 4 -> validation', async () => {
    const { owner } = await world();
    await expectCode(
      updateCompanySettings(db, owner, { tracking: { screenshotsPer10Min: 4 as never } }),
      'validation',
    );
  });

  it('idle, retention and name bounds -> validation', async () => {
    const { owner } = await world();
    await expectCode(updateCompanySettings(db, owner, { tracking: { idleMinutes: 0 } }), 'validation');
    await expectCode(updateCompanySettings(db, owner, { tracking: { idleMinutes: 61 } }), 'validation');
    await expectCode(updateCompanySettings(db, owner, { screenshotRetentionDays: 6 }), 'validation');
    await expectCode(updateCompanySettings(db, owner, { screenshotRetentionDays: 731 }), 'validation');
    await expectCode(updateCompanySettings(db, owner, { name: '   ' }), 'validation');
    await expectCode(updateCompanySettings(db, owner, { name: 'x'.repeat(121) }), 'validation');
  });

  it('manager cannot change settings -> forbidden', async () => {
    const { manager } = await world();
    await expectCode(updateCompanySettings(db, manager, { name: 'Nope' }), 'forbidden');
    await expectCode(
      setCompanySchedule(db, manager, { weekdays: [1], startMinute: 540, endMinute: 1080 }),
      'forbidden',
    );
    await expectCode(getCompanySettings(db, manager), 'forbidden');
  });

  it('saves settings and reads them back', async () => {
    const { owner, admin, company } = await world();
    await updateCompanySettings(db, admin, {
      name: '  Atelier  ',
      timezone: 'Africa/Tunis',
      tracking: {
        screenshotsPer10Min: 2,
        blurScreenshots: true,
        idleMinutes: 10,
        trackWindowTitles: true,
      },
      screenshotRetentionDays: 90,
    });
    expect(await getCompanySettings(db, owner)).toEqual({
      name: 'Atelier',
      timezone: 'Africa/Tunis',
      tracking: {
        screenshotsPer10Min: 2,
        blurScreenshots: true,
        idleMinutes: 10,
        trackWindowTitles: true,
        trackFullUrls: false,
      },
      screenshotRetentionDays: 90,
    });
    const [row] = await db.select().from(companies).where(eq(companies.id, company.id));
    expect(row!.name).toBe('Atelier');
  });

  it('night schedule saved (22:00-06:00 round-trips) and is upserted', async () => {
    const { owner, company } = await world();
    await setCompanySchedule(db, owner, { weekdays: [1, 2, 3, 4, 5], startMinute: 1320, endMinute: 360 });
    expect(await getCompanySchedule(db, owner)).toEqual({
      weekdays: [1, 2, 3, 4, 5],
      startMinute: 1320,
      endMinute: 360,
    });
    await setCompanySchedule(db, owner, { weekdays: [6, 7], startMinute: 540, endMinute: 1080 });
    const rows = await db.select().from(schedules).where(eq(schedules.companyId, company.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: 'company', weekdays: [6, 7], startMinute: 540, endMinute: 1080 });
  });

  it('invalid schedules -> validation', async () => {
    const { owner } = await world();
    const ok: Schedule = { weekdays: [1], startMinute: 540, endMinute: 1080 };
    await expectCode(setCompanySchedule(db, owner, { ...ok, weekdays: [] }), 'validation');
    await expectCode(setCompanySchedule(db, owner, { ...ok, weekdays: [8 as never] }), 'validation');
    await expectCode(setCompanySchedule(db, owner, { ...ok, startMinute: 1440 }), 'validation');
    await expectCode(setCompanySchedule(db, owner, { ...ok, endMinute: -1 }), 'validation');
    await expectCode(setCompanySchedule(db, owner, { ...ok, endMinute: 540 }), 'validation');
  });

  it('audit row on settings change, with changed keys only', async () => {
    const { owner, company } = await world();
    await updateCompanySettings(db, owner, { name: 'Renamed', tracking: { idleMinutes: 5 } });
    await setCompanySchedule(db, owner, { weekdays: [1], startMinute: 1320, endMinute: 360 });
    const rows = await db.select().from(auditLog).where(eq(auditLog.companyId, company.id));
    const settings = rows.find((r) => r.action === 'settings.updated');
    expect(settings!.meta).toEqual({ changed: { name: { from: 'Acme', to: 'Renamed' } } });
    expect(rows.some((r) => r.action === 'schedule.updated')).toBe(true);
  });
});

describe('saveCompanySettings: settings and schedule in one transaction', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  async function owner() {
    const company = await insertCompany(db, { name: 'Acme', timezone: 'Africa/Tunis' });
    return {
      company,
      viewer: viewerFor(await insertMembership(db, company.id, (await insertUser(db)).id, 'owner')),
    };
  }
  const nameOf = async (id: string) =>
    (await db.select().from(companies).where(eq(companies.id, id)))[0]!.name;
  const office: Schedule = { weekdays: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080 };

  it('saves both, audited', async () => {
    const { company, viewer } = await owner();
    await saveCompanySettings(db, viewer, {
      settings: { name: 'Atelier', timezone: 'Europe/Paris', tracking: { idleMinutes: 10 } },
      schedule: office,
    });
    expect(await getCompanySettings(db, viewer)).toMatchObject({
      name: 'Atelier',
      timezone: 'Europe/Paris',
      tracking: { idleMinutes: 10 },
    });
    expect(await getCompanySchedule(db, viewer)).toEqual(office);
    const actions = (await db.select().from(auditLog).where(eq(auditLog.companyId, company.id))).map(
      (r) => r.action,
    );
    expect(actions.sort()).toEqual(['schedule.updated', 'settings.updated']);
  });

  it('an invalid schedule leaves the settings unchanged', async () => {
    const { company, viewer } = await owner();
    await expectCode(
      saveCompanySettings(db, viewer, { settings: { name: 'Atelier' }, schedule: { ...office, weekdays: [] } }),
      'validation',
    );
    expect(await nameOf(company.id)).toBe('Acme');
    expect(await getCompanySchedule(db, viewer)).toBeNull();
  });

  it('a schedule the database refuses rolls the settings back too', async () => {
    const { company, viewer } = await owner();
    // Valid for the service, refused by the table: the failure happens after the settings write.
    await db.execute(sql`alter table schedules add constraint test_refuse check (start_minute <> 541)`);
    await expect(
      saveCompanySettings(db, viewer, {
        settings: { name: 'Atelier', tracking: { idleMinutes: 10 } },
        schedule: { ...office, startMinute: 541 },
      }),
    ).rejects.toThrow();
    expect(await nameOf(company.id)).toBe('Acme');
    expect((await getCompanySettings(db, viewer)).tracking.idleMinutes).toBe(5);
    expect(await getCompanySchedule(db, viewer)).toBeNull();
    expect(await db.select().from(auditLog).where(eq(auditLog.companyId, company.id))).toEqual([]);
  });

  it('only people who manage settings', async () => {
    const { company } = await owner();
    const manager = viewerFor(await insertMembership(db, company.id, (await insertUser(db)).id, 'manager'));
    await expectCode(saveCompanySettings(db, manager, { settings: { name: 'X' }, schedule: office }), 'forbidden');
  });
});

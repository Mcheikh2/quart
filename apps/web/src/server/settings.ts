import { and, eq } from 'drizzle-orm';
import { IANAZone } from 'luxon';
import type { IsoWeekday, Schedule, TrackingSettings } from '@quart/shared';
import { audit } from '@/server/audit';
import type { Viewer } from '@/server/auth/viewer';
import type { Db } from '@/server/db/client';
import { companies, schedules } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { assertCan } from '@/server/permissions';

export interface CompanySettings {
  name: string;
  timezone: string;
  tracking: TrackingSettings;
  screenshotRetentionDays: number;
}

export interface SettingsInput {
  name?: string;
  timezone?: string;
  tracking?: Partial<TrackingSettings>;
  screenshotRetentionDays?: number;
}

function invalid(): never {
  throw new AppError('validation', 422);
}

function intIn(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) invalid();
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid();
  return value;
}

export async function getCompanySettings(db: Db, viewer: Viewer): Promise<CompanySettings> {
  await assertCan(db, viewer, 'settings.manage');
  const [c] = await db.select().from(companies).where(eq(companies.id, viewer.companyId));
  if (!c) throw new AppError('not_found', 404);
  return {
    name: c.name,
    timezone: c.timezone,
    tracking: {
      screenshotsPer10Min: c.screenshotsPer10Min as TrackingSettings['screenshotsPer10Min'],
      blurScreenshots: c.blurScreenshots,
      idleMinutes: c.idleMinutes,
      trackWindowTitles: c.trackWindowTitles,
      trackFullUrls: c.trackFullUrls,
    },
    screenshotRetentionDays: c.screenshotRetentionDays,
  };
}

/** The settings columns to write, validated; nothing is read or written here. */
function validSettings(input: SettingsInput): Record<string, string | number | boolean> {
  const next: Record<string, string | number | boolean> = {};
  if (input.name !== undefined) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > 120) invalid();
    next.name = name;
  }
  if (input.timezone !== undefined) {
    if (typeof input.timezone !== 'string' || !IANAZone.isValidZone(input.timezone)) invalid();
    next.timezone = input.timezone;
  }
  const tr = input.tracking;
  if (tr?.screenshotsPer10Min !== undefined) next.screenshotsPer10Min = intIn(tr.screenshotsPer10Min, 0, 3);
  if (tr?.idleMinutes !== undefined) next.idleMinutes = intIn(tr.idleMinutes, 1, 60);
  if (tr?.blurScreenshots !== undefined) next.blurScreenshots = bool(tr.blurScreenshots);
  if (tr?.trackWindowTitles !== undefined) next.trackWindowTitles = bool(tr.trackWindowTitles);
  if (tr?.trackFullUrls !== undefined) next.trackFullUrls = bool(tr.trackFullUrls);
  if (input.screenshotRetentionDays !== undefined) {
    next.screenshotRetentionDays = intIn(input.screenshotRetentionDays, 7, 730);
  }
  return next;
}

/** A company schedule, validated: days 1–7 once each and sorted, distinct start and end. */
function validSchedule(schedule: Schedule): Schedule {
  const days = schedule?.weekdays;
  if (!Array.isArray(days) || days.length === 0) invalid();
  for (const d of days) intIn(d, 1, 7);
  const weekdays = [...new Set(days)].sort((a, b) => a - b) as IsoWeekday[];
  const startMinute = intIn(schedule.startMinute, 0, 1439);
  const endMinute = intIn(schedule.endMinute, 0, 1439);
  if (startMinute === endMinute) invalid();
  return { weekdays, startMinute, endMinute };
}

/** Locks the company row, which serialises every settings and schedule save of the company. */
async function lockCompanyRow(tx: Db, viewer: Viewer) {
  const [current] = await tx
    .select()
    .from(companies)
    .where(eq(companies.id, viewer.companyId))
    .for('update');
  if (!current) throw new AppError('not_found', 404);
  return current;
}

/** Writes the changed settings and audits them, inside the caller's transaction. */
async function applySettings(
  tx: Db,
  viewer: Viewer,
  current: Awaited<ReturnType<typeof lockCompanyRow>>,
  next: Record<string, string | number | boolean>,
): Promise<void> {
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  const patch: Record<string, unknown> = {};
  for (const [key, to] of Object.entries(next)) {
    const from = (current as Record<string, unknown>)[key];
    if (from !== to) {
      changed[key] = { from, to };
      patch[key] = to;
    }
  }
  if (Object.keys(changed).length === 0) return;
  await tx.update(companies).set(patch).where(eq(companies.id, viewer.companyId));
  await audit(tx, {
    companyId: viewer.companyId,
    actorUserId: viewer.userId,
    action: 'settings.updated',
    targetType: 'company',
    targetId: viewer.companyId,
    meta: { changed },
  });
}

/** Upserts the single company-scope schedule and audits it, inside the caller's transaction. */
async function applySchedule(tx: Db, viewer: Viewer, schedule: Schedule): Promise<void> {
  const { weekdays, startMinute, endMinute } = schedule;
  const [existing] = await tx
    .select()
    .from(schedules)
    .where(and(eq(schedules.companyId, viewer.companyId), eq(schedules.scope, 'company')))
    .orderBy(schedules.createdAt, schedules.id)
    .limit(1);
  let id: string;
  if (existing) {
    await tx
      .update(schedules)
      .set({ weekdays, startMinute, endMinute })
      .where(eq(schedules.id, existing.id));
    id = existing.id;
  } else {
    const [row] = await tx
      .insert(schedules)
      .values({ companyId: viewer.companyId, scope: 'company', weekdays, startMinute, endMinute })
      .returning({ id: schedules.id });
    id = row!.id;
  }
  await audit(tx, {
    companyId: viewer.companyId,
    actorUserId: viewer.userId,
    action: 'schedule.updated',
    targetType: 'schedule',
    targetId: id,
    meta: {
      from: existing
        ? {
            weekdays: existing.weekdays,
            startMinute: existing.startMinute,
            endMinute: existing.endMinute,
          }
        : null,
      to: { weekdays, startMinute, endMinute },
    },
  });
}

export async function updateCompanySettings(
  db: Db,
  viewer: Viewer,
  input: SettingsInput,
): Promise<void> {
  await assertCan(db, viewer, 'settings.manage');
  const next = validSettings(input);
  await db.transaction(async (tx) => {
    await applySettings(tx, viewer, await lockCompanyRow(tx, viewer), next);
  });
}

export async function getCompanySchedule(db: Db, viewer: Viewer): Promise<Schedule | null> {
  await assertCan(db, viewer, 'settings.manage');
  const [row] = await db
    .select()
    .from(schedules)
    .where(and(eq(schedules.companyId, viewer.companyId), eq(schedules.scope, 'company')))
    .orderBy(schedules.createdAt, schedules.id)
    .limit(1);
  return row
    ? { weekdays: row.weekdays, startMinute: row.startMinute, endMinute: row.endMinute }
    : null;
}

/** The company has one company-scope schedule: this updates it, or creates it the first time. */
export async function setCompanySchedule(db: Db, viewer: Viewer, schedule: Schedule): Promise<void> {
  await assertCan(db, viewer, 'settings.manage');
  const valid = validSchedule(schedule);
  await db.transaction(async (tx) => {
    await lockCompanyRow(tx, viewer);
    await applySchedule(tx, viewer, valid);
  });
}

/**
 * The Settings page's save: the company settings and the company schedule, validated first and
 * written in one transaction, so a failure leaves both as they were.
 */
export async function saveCompanySettings(
  db: Db,
  viewer: Viewer,
  input: { settings: SettingsInput; schedule: Schedule },
): Promise<void> {
  await assertCan(db, viewer, 'settings.manage');
  const next = validSettings(input.settings);
  const schedule = validSchedule(input.schedule);
  await db.transaction(async (tx) => {
    const current = await lockCompanyRow(tx, viewer);
    await applySettings(tx, viewer, current, next);
    await applySchedule(tx, viewer, schedule);
  });
}

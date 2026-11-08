'use server';

import { revalidatePath } from 'next/cache';
import { IANAZone } from 'luxon';
import type { IsoWeekday, TrackingSettings } from '@quart/shared';
import { saveCompanySettings } from '@/server/settings';
import { runAction, text } from '../action';
import { t } from '@quart/shared';
import { parseClock } from './view';

export interface SettingsState {
  error?: string;
  saved?: boolean;
}

/** Whole numbers only: "5" is 5, "5.5" and "" are not numbers here. */
function whole(raw: string): number {
  return /^\d{1,4}$/.test(raw.trim()) ? Number(raw) : Number.NaN;
}

export async function saveSettingsAction(
  _prev: SettingsState,
  form: FormData,
): Promise<SettingsState> {
  const res = await runAction(async ({ db, viewer }): Promise<{ error?: string }> => {
    const { locale } = viewer;
    const fail = (key: Parameters<typeof t>[1]) => ({ error: t(locale, key) });

    const name = text(form, 'name').trim();
    if (name.length < 1 || name.length > 120) return fail('settings.error.name');
    const timezone = text(form, 'timezone');
    if (!IANAZone.isValidZone(timezone)) return fail('settings.error.timezone');
    const days = [...new Set(form.getAll('day').map((d) => Number(d)))].filter(
      (d) => Number.isInteger(d) && d >= 1 && d <= 7,
    ) as IsoWeekday[];
    if (days.length === 0) return fail('settings.error.days');
    const start = parseClock(text(form, 'start'));
    const end = parseClock(text(form, 'end'));
    if (start === null || end === null) return fail('settings.error.time');
    if (start === end) return fail('settings.error.sameTime');
    const idle = whole(text(form, 'idle'));
    if (!(idle >= 1 && idle <= 60)) return fail('settings.error.idle');
    const retention = whole(text(form, 'retention'));
    if (!(retention >= 7 && retention <= 730)) return fail('settings.error.retention');
    const shots = whole(text(form, 'screenshots'));
    if (!(shots >= 0 && shots <= 3)) return fail('errors.validation');

    const tracking: TrackingSettings = {
      screenshotsPer10Min: shots as TrackingSettings['screenshotsPer10Min'],
      blurScreenshots: text(form, 'blur') === 'on',
      idleMinutes: idle,
      trackWindowTitles: text(form, 'titles') === 'on',
      trackFullUrls: text(form, 'urls') === 'on',
    };
    // One transaction: a schedule that fails leaves the settings as they were.
    await saveCompanySettings(db, viewer, {
      settings: { name, timezone, tracking, screenshotRetentionDays: retention },
      schedule: { weekdays: days, startMinute: start, endMinute: end },
    });
    revalidatePath('/settings');
    return {};
  });
  if (res.error !== undefined) return { error: res.error };
  return res.value.error ? { error: res.value.error } : { saved: true };
}

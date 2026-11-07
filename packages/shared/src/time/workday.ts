import { DateTime, IANAZone } from 'luxon';
import type { IsoWeekday, Schedule } from './schedule';
import { SHIFT_GRACE_MINUTES } from './schedule';

function assertZone(timezone: string): void {
  if (!timezone || !IANAZone.isValidZone(timezone)) {
    throw new RangeError(`Invalid time zone: "${timezone}"`);
  }
}

/** The absolute window of the shift that starts on local `day` (YYYY-MM-DD), or null if not a work day.
 * Throws RangeError for an invalid time zone or day string. */
export function shiftWindow(
  day: string,
  schedule: Schedule,
  timezone: string,
): { start: Date; end: Date } | null {
  assertZone(timezone);
  const midnight = DateTime.fromISO(day, { zone: timezone });
  if (!midnight.isValid) throw new RangeError(`Invalid day: "${day}"`);
  if (!schedule.weekdays.includes(midnight.weekday as IsoWeekday)) return null;
  // Set local wall-clock times on a calendar day (not add elapsed minutes), so DST days keep 06:00 as 06:00.
  const atMinute = (d: DateTime, m: number) =>
    d.set({ hour: Math.floor(m / 60), minute: m % 60, second: 0, millisecond: 0 });
  const start = atMinute(midnight, schedule.startMinute);
  const crossesMidnight = schedule.endMinute <= schedule.startMinute;
  const endDay = crossesMidnight ? midnight.plus({ days: 1 }) : midnight;
  const end = atMinute(endDay, schedule.endMinute);
  return { start: start.toJSDate(), end: end.toJSDate() };
}

/** The work day (YYYY-MM-DD) an instant belongs to. See spec section 4.4. */
export function attributeWorkDay(
  at: Date,
  schedule: Schedule | null,
  timezone: string,
  graceMinutes: number = SHIFT_GRACE_MINUTES,
): string {
  assertZone(timezone);
  if (Number.isNaN(at.getTime())) throw new RangeError("Invalid date");
  const local = DateTime.fromJSDate(at, { zone: timezone });
  const localDay = local.toISODate();
  if (localDay === null) throw new RangeError("Invalid date");
  if (!schedule) return localDay;

  const t = at.getTime();
  const graceMs = graceMinutes * 60_000;
  const prevDay = local.minus({ days: 1 }).toISODate();
  if (prevDay === null) throw new RangeError("Invalid date");
  const candidates = [localDay, prevDay];

  let best: { day: string; contains: boolean; start: number } | null = null;
  for (const day of candidates) {
    const w = shiftWindow(day, schedule, timezone);
    if (!w) continue;
    const s = w.start.getTime();
    const e = w.end.getTime();
    const contains = t >= s && t < e;
    if (!contains && !(t >= e && t <= e + graceMs)) continue;
    if (
      !best ||
      (contains && !best.contains) ||
      (contains === best.contains && s > best.start)
    ) {
      best = { day, contains, start: s };
    }
  }
  return best ? best.day : localDay;
}

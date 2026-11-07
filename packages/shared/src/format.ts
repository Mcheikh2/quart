import type { Locale } from './i18n';

export function formatDuration(locale: Locale, seconds: number): string {
  const totalMinutes = Math.floor(Math.max(0, seconds) / 60);
  const h = Math.floor(totalMinutes / 60);
  const m = String(totalMinutes % 60).padStart(2, '0');
  return locale === 'fr' ? `${h} h ${m}` : `${h}h ${m}m`;
}

export function formatPercent(locale: Locale, ratio: number): string {
  const n = Math.round(ratio * 100);
  return locale === 'fr' ? `${n}\u00a0%` : `${n}%`;
}

/** HH:mm, 24-hour, in an explicit IANA time zone (independent of the machine's). */
export function formatClock(instant: Date | string, timezone: string): string {
  const date = typeof instant === 'string' ? new Date(instant) : instant;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('hour')}:${get('minute')}`;
}

/** `day` is YYYY-MM-DD; output like "Jeudi 5 novembre" / "Thursday 5 November". */
export function formatLongDate(locale: Locale, day: string): string {
  const [y, mo, d] = day.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, mo - 1, d));
  const s = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'fr-FR', {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(date);
  const clean = s.replace(',', '');
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/** Curated IANA zones for the sign-up select; the browser's own zone is added when missing. */
export const CURATED_ZONES = [
  'Africa/Tunis',
  'Europe/Paris',
  'Africa/Algiers',
  'Africa/Casablanca',
  'Europe/Brussels',
  'America/Montreal',
  'Europe/London',
  'Europe/Zurich',
  'Africa/Cairo',
  'Asia/Dubai',
  'America/New_York',
  'UTC',
] as const;

export const DEFAULT_ZONE = 'Africa/Tunis';

/** "America/Port_of_Spain" becomes "Port of Spain". */
export function cityOf(zone: string): string {
  return (zone.split('/').pop() ?? zone).replace(/_/g, ' ');
}

/** "UTC+01:00" for the zone at that instant. */
export function offsetOf(zone: string, at: Date): string {
  try {
    const part = new Intl.DateTimeFormat('en', { timeZone: zone, timeZoneName: 'longOffset' })
      .formatToParts(at)
      .find((p) => p.type === 'timeZoneName')?.value;
    if (!part || part === 'GMT') return 'UTC+00:00';
    return part.replace('GMT', 'UTC');
  } catch {
    return 'UTC';
  }
}

export function zoneLabel(zone: string, at: Date): string {
  return zone === 'UTC' ? 'UTC' : `${cityOf(zone)} (${offsetOf(zone, at)})`;
}

/** The 24-hour wall-clock time in a zone, as "14:32". */
export function clockIn(zone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(at);
}

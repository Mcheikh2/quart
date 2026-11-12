'use client';

import { useState, useSyncExternalStore } from 'react';
import { Select } from '@/components/Select';
import { CURATED_ZONES, cityOf, clockIn, zoneLabel } from './timezones';
import s from '../auth.module.css';

const noopSubscribe = () => () => {};
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const noZone = () => null;

/** Minute-resolution clock, null on the server so the first render matches. */
function subscribeMinute(cb: () => void) {
  const id = setInterval(cb, 15_000);
  return () => clearInterval(id);
}
const minuteNow = () => Math.floor(Date.now() / 60_000) * 60_000;

/**
 * Time zone select. It starts on the server's value (the zone the person already chose, or the
 * default) and moves to the browser's zone after hydration unless they have picked one.
 */
export function TimezoneField({
  label,
  hintTemplate,
  error,
  chosen,
  defaultZone,
  nowIso,
  draftHintTemplate,
}: {
  label: string;
  /** Translated hint with {time} and {city} left in place. */
  hintTemplate: string;
  error?: string;
  /** A zone the person submitted before (kept after an error), or their sign-up's. */
  chosen?: string;
  defaultZone: string;
  /** Server time, so offsets in the option labels are identical on both renders. */
  nowIso: string;
  /**
   * "Terminer la création…": `chosen` came from the sign-up, and while it is still the one shown,
   * this hint says so ("Repris de votre inscription : …"), with {time} and {city} left in place.
   */
  draftHintTemplate?: string;
}) {
  const detected = useSyncExternalStore(noopSubscribe, browserZone, noZone);
  const minute = useSyncExternalStore(subscribeMinute, minuteNow, noZone);
  const [picked, setPicked] = useState<string | null>(chosen ?? null);

  const zone = picked ?? detected ?? defaultZone;
  const zones: string[] = [...CURATED_ZONES];
  for (const extra of [detected, picked]) if (extra && !zones.includes(extra)) zones.unshift(extra);
  const at = new Date(nowIso);

  const fromDraft = Boolean(draftHintTemplate && chosen && zone === chosen);
  const showHint = !error && minute !== null && (fromDraft || (detected && zone === detected));
  const template = fromDraft ? draftHintTemplate! : hintTemplate;
  const hint = showHint
    ? template.split(/(\{time\}|\{city\})/).map((piece, i) =>
        piece === '{time}' ? (
          <b key={i}>{clockIn(zone, new Date(minute))}</b>
        ) : piece === '{city}' ? (
          cityOf(zone)
        ) : (
          piece
        ),
      )
    : undefined;

  return (
    <Select
      id="timezone"
      name="timezone"
      className={s.wide}
      label={label}
      value={zone}
      onChange={(e) => setPicked(e.target.value)}
      options={zones.map((z) => ({ value: z, label: zoneLabel(z, at) }))}
      hint={hint}
      error={error}
    />
  );
}

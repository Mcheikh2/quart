'use client';

import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { Field, describe } from '../fields';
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
}: {
  label: ReactNode;
  /** Translated hint with {time} and {city} left in place. */
  hintTemplate: string;
  error?: string;
  /** A zone the person submitted before (kept after an error). */
  chosen?: string;
  defaultZone: string;
  /** Server time, so offsets in the option labels are identical on both renders. */
  nowIso: string;
}) {
  const detected = useSyncExternalStore(noopSubscribe, browserZone, noZone);
  const minute = useSyncExternalStore(subscribeMinute, minuteNow, noZone);
  const [picked, setPicked] = useState<string | null>(chosen ?? null);

  const zone = picked ?? detected ?? defaultZone;
  const zones: string[] = [...CURATED_ZONES];
  for (const extra of [detected, picked]) if (extra && !zones.includes(extra)) zones.unshift(extra);
  const at = new Date(nowIso);

  const showHint = !error && detected && zone === detected && minute !== null;
  const hint = showHint
    ? hintTemplate.split(/(\{time\}|\{city\})/).map((piece, i) =>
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
    <Field id="timezone" label={label} error={error} hint={hint}>
      <select
        id="timezone"
        name="timezone"
        className={s.inp}
        value={zone}
        onChange={(e) => setPicked(e.target.value)}
        {...describe('timezone', error, Boolean(hint))}
      >
        {zones.map((z) => (
          <option key={z} value={z}>
            {zoneLabel(z, at)}
          </option>
        ))}
      </select>
    </Field>
  );
}

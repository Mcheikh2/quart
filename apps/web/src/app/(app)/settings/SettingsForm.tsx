'use client';

import { useActionState, useEffect, useMemo, useState, useTransition, type ReactNode } from 'react';
import { t, type IsoWeekday, type Locale, type TrackingSettings } from '@quart/shared';
import { bold } from '../../(auth)/fields';
import { cityOf, clockIn } from '../../(auth)/signup/timezones';
import { saveSettingsAction, type SettingsState } from './actions';
import {
  buildStrip,
  dayName,
  describeRecording,
  formatMinutes,
  nightRules,
  parseClock,
  retentionApprox,
  summarizeSchedule,
  type ZoneOption,
} from './view';
import ui from '../ui.module.css';
import s from './settings.module.css';

export interface SettingsValues {
  name: string;
  timezone: string;
  weekdays: IsoWeekday[];
  startMinute: number;
  endMinute: number;
  tracking: TrackingSettings;
  retentionDays: number;
}

const DAYS = [1, 2, 3, 4, 5, 6, 7] as const;

function toNumber(raw: string): number {
  return /^\d{1,4}$/.test(raw.trim()) ? Number(raw) : Number.NaN;
}

/** A segmented switch of real radios: it submits with the form and works with the keyboard. */
function Choice({
  name,
  value,
  options,
  onChange,
  label,
}: {
  name: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  label: string;
}) {
  return (
    <div className={ui.switch} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <label key={o.value}>
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={value === o.value}
            onChange={() => onChange(o.value)}
          />
          {o.label}
        </label>
      ))}
    </div>
  );
}

function Row({
  title,
  hint,
  children,
}: {
  title: string;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className={s.set}>
      <div>
        <b>{title}</b>
        <p>{hint}</p>
      </div>
      <div className={s.ctl}>{children}</div>
    </div>
  );
}

/**
 * The whole Settings screen as one form, so the right-hand summary and the schedule strip can
 * follow what is being typed. Nothing is saved until the button; the server action validates again.
 */
export function SettingsForm({
  locale,
  initial,
  zones,
  nowIso,
}: {
  locale: Locale;
  initial: SettingsValues;
  zones: { common: ZoneOption[]; all: ZoneOption[] };
  nowIso: string;
}) {
  const [state, action, pending] = useActionState<SettingsState, FormData>(saveSettingsAction, {});
  const [, startSave] = useTransition();
  const [name, setName] = useState(initial.name);
  const [timezone, setTimezone] = useState(initial.timezone);
  const [days, setDays] = useState<number[]>(initial.weekdays);
  const [start, setStart] = useState(formatMinutes(initial.startMinute));
  const [end, setEnd] = useState(formatMinutes(initial.endMinute));
  const [shots, setShots] = useState(String(initial.tracking.screenshotsPer10Min));
  const [blur, setBlur] = useState(initial.tracking.blurScreenshots ? 'on' : 'off');
  const [idle, setIdle] = useState(String(initial.tracking.idleMinutes));
  const [titles, setTitles] = useState(initial.tracking.trackWindowTitles ? 'on' : 'off');
  const [urls, setUrls] = useState(initial.tracking.trackFullUrls ? 'on' : 'off');
  const [retention, setRetention] = useState(String(initial.retentionDays));
  const [now, setNow] = useState(() => new Date(nowIso).getTime());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);

  // The preview follows valid input and holds on the last good values while a field is half typed.
  const startMinute = parseClock(start);
  const endMinute = parseClock(end);
  const timeInvalid = startMinute === null || endMinute === null;
  const schedule = {
    weekdays: [...days].sort((a, b) => a - b) as IsoWeekday[],
    startMinute: startMinute ?? initial.startMinute,
    endMinute: endMinute ?? initial.endMinute,
  };
  const sameTime = !timeInvalid && startMinute === endMinute;
  const drawable = days.length > 0 && !sameTime;
  const summary = summarizeSchedule(locale, schedule);
  const strip = buildStrip(locale, schedule);
  const rules = nightRules(locale, schedule);

  const idleN = toNumber(idle);
  const retentionN = toNumber(retention);
  const tracking: TrackingSettings = {
    screenshotsPer10Min: Number(shots) as TrackingSettings['screenshotsPer10Min'],
    blurScreenshots: blur === 'on',
    idleMinutes: idleN >= 1 && idleN <= 60 ? idleN : initial.tracking.idleMinutes,
    trackWindowTitles: titles === 'on',
    trackFullUrls: urls === 'on',
  };
  const retentionDays = retentionN >= 7 && retentionN <= 730 ? retentionN : initial.retentionDays;
  const recording = describeRecording(locale, tracking, retentionDays);

  const onOff = [
    { value: 'off', label: t(locale, 'common.off') },
    { value: 'on', label: t(locale, 'common.on') },
  ];
  const tzHint = bold(t(locale, 'settings.company.hint', { city: cityOf(timezone) }), {
    time: clockIn(timezone, new Date(now)),
  });
  // Some 400 options: built once, not on every keystroke.
  const zoneOptions = useMemo(() => {
    const option = (z: ZoneOption) => (
      <option key={z.value} value={z.value}>
        {z.label}
      </option>
    );
    return (
      <>
        <optgroup label={t(locale, 'settings.company.zonesCommon')}>
          {zones.common.map(option)}
        </optgroup>
        <optgroup label={t(locale, 'settings.company.zonesAll')}>{zones.all.map(option)}</optgroup>
      </>
    );
  }, [locale, zones]);

  return (
    <form
      className={ui.body}
      noValidate
      // Not <form action>: React would reset the controlled fields to their first values after a save.
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        startSave(() => action(data));
      }}
    >
      <div>
        <section className={s.sec}>
          <h2 className={ui.h4}>{t(locale, 'settings.company.title')}</h2>
          <div className={ui.sheet}>
            <div className={s.co}>
              <div className={ui.field}>
                <label className={ui.lbl} htmlFor="company-name">
                  {t(locale, 'settings.company.name')}
                </label>
                <input
                  id="company-name"
                  name="name"
                  className={ui.inp}
                  value={name}
                  maxLength={120}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
              <div className={ui.field} style={{ marginTop: 0 }}>
                <label className={ui.lbl} htmlFor="company-timezone">
                  {t(locale, 'settings.company.timezone')}
                </label>
                <select
                  id="company-timezone"
                  name="timezone"
                  className={ui.inp}
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                >
                  {zoneOptions}
                </select>
                <span className={ui.hint} style={{ display: 'block' }}>
                  {tzHint}
                </span>
              </div>
            </div>
          </div>
        </section>

        <section className={s.sec}>
          <h2 className={ui.h4}>{t(locale, 'settings.schedule.title')}</h2>
          <p className={s.sub}>{t(locale, 'settings.schedule.sub')}</p>
          <div className={ui.sheet}>
            <div className={s.sched}>
              <div className={s.ctrls}>
                <div>
                  <span className={ui.lbl} id="days-label">
                    {t(locale, 'settings.schedule.days')}
                  </span>
                  <div
                    className={`${ui.switch} ${ui.cells}`}
                    role="group"
                    aria-labelledby="days-label"
                  >
                    {DAYS.map((d) => (
                      <label key={d} title={dayName(locale, d, 'long')}>
                        <input
                          type="checkbox"
                          name="day"
                          value={d}
                          checked={days.includes(d)}
                          aria-label={dayName(locale, d, 'long')}
                          onChange={(e) =>
                            setDays(e.target.checked ? [...days, d] : days.filter((x) => x !== d))
                          }
                        />
                        {dayName(locale, d, 'short')}
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <label className={ui.lbl} htmlFor="schedule-start">
                    {t(locale, 'settings.schedule.start')}
                  </label>
                  <input
                    id="schedule-start"
                    name="start"
                    className={`${ui.inp} ${s.tm}`}
                    value={start}
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="09:00"
                    maxLength={5}
                    aria-invalid={startMinute === null ? true : undefined}
                    onChange={(e) => setStart(e.target.value)}
                  />
                </div>
                <div>
                  <label className={ui.lbl} htmlFor="schedule-end">
                    {t(locale, 'settings.schedule.end')}
                  </label>
                  <span className={s.withNext}>
                    <input
                      id="schedule-end"
                      name="end"
                      className={`${ui.inp} ${s.tm}`}
                      value={end}
                      inputMode="numeric"
                      autoComplete="off"
                      placeholder="18:00"
                      maxLength={5}
                      aria-invalid={endMinute === null ? true : undefined}
                      onChange={(e) => setEnd(e.target.value)}
                    />
                    {drawable && summary.night ? (
                      <span className={s.next}>{t(locale, 'settings.schedule.nextDay')}</span>
                    ) : null}
                  </span>
                </div>
              </div>

              {drawable ? (
                <div className={s.strip} aria-hidden="true">
                  <div className={s.axis}>
                    {strip.ticks.map((tick, i) => {
                      const last = i === strip.ticks.length - 1;
                      const cls = tick.flush ? s.flush : i === 0 ? s.first : last ? s.last : undefined;
                      return (
                        <span key={i} className={cls} style={{ left: `${tick.at}%` }}>
                          {tick.day ? <b>{tick.day}</b> : null}
                          {tick.label}
                        </span>
                      );
                    })}
                  </div>
                  <div className={s.track}>
                    {strip.segments.map((seg, i) => (
                      <i key={i} className={s.seg} style={{ left: `${seg.left}%`, width: `${seg.width}%` }} />
                    ))}
                    {strip.midnight !== undefined ? (
                      <span className={s.mid} style={{ left: `${strip.midnight}%` }} />
                    ) : null}
                  </div>
                  {strip.under ? (
                    <div className={s.under}>
                      <span style={{ left: `${strip.under.at}%` }}>{strip.under.label}</span>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <p className={s.sum} aria-live="polite">
                {drawable ? (
                  <>
                    <b>{summary.lead}</b>, {summary.tail}.
                  </>
                ) : days.length === 0 ? (
                  t(locale, 'settings.error.days')
                ) : (
                  t(locale, 'settings.error.sameTime')
                )}
              </p>
              {timeInvalid ? (
                <p className={ui.err} role="alert">
                  {t(locale, 'settings.error.time')}
                </p>
              ) : null}
              {rules.length > 0 && drawable ? (
                <ul className={s.rules}>
                  {rules.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              ) : (
                <p className={`${ui.hint} ${s.schedHint}`}>{t(locale, 'settings.schedule.hint')}</p>
              )}
            </div>
          </div>
        </section>

        <section className={s.sec}>
          <h2 className={ui.h4}>{t(locale, 'settings.tracking.title')}</h2>
          <p className={s.sub}>{t(locale, 'settings.tracking.sub')}</p>
          <div className={ui.sheet}>
            <Row
              title={t(locale, 'settings.tracking.screenshots.title')}
              hint={t(locale, 'settings.tracking.screenshots.hint')}
            >
              <Choice
                name="screenshots"
                value={shots}
                onChange={setShots}
                label={t(locale, 'settings.tracking.screenshots.title')}
                options={[
                  { value: '0', label: t(locale, 'common.none') },
                  { value: '1', label: '1' },
                  { value: '2', label: '2' },
                  { value: '3', label: '3' },
                ]}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.blur.title')}
              hint={t(locale, 'settings.tracking.blur.hint')}
            >
              <Choice
                name="blur"
                value={blur}
                onChange={setBlur}
                label={t(locale, 'settings.tracking.blur.title')}
                options={onOff}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.idle.title')}
              hint={t(locale, 'settings.tracking.idle.hint')}
            >
              <label className={s.unit}>
                <input
                  name="idle"
                  type="number"
                  min={1}
                  max={60}
                  value={idle}
                  aria-label={t(locale, 'settings.tracking.idle.title')}
                  aria-invalid={idleN >= 1 && idleN <= 60 ? undefined : true}
                  onChange={(e) => setIdle(e.target.value)}
                />
                <span>{t(locale, 'settings.tracking.idle.unit')}</span>
              </label>
            </Row>
            <Row
              title={t(locale, 'settings.tracking.titles.title')}
              hint={t(locale, 'settings.tracking.titles.hint')}
            >
              <Choice
                name="titles"
                value={titles}
                onChange={setTitles}
                label={t(locale, 'settings.tracking.titles.title')}
                options={onOff}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.urls.title')}
              hint={t(locale, 'settings.tracking.urls.hint')}
            >
              <Choice
                name="urls"
                value={urls}
                onChange={setUrls}
                label={t(locale, 'settings.tracking.urls.title')}
                options={onOff}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.retention.title')}
              hint={t(locale, 'settings.tracking.retention.hint')}
            >
              <label className={s.unit}>
                <input
                  name="retention"
                  type="number"
                  min={7}
                  max={730}
                  value={retention}
                  className={s.wide}
                  aria-label={t(locale, 'settings.tracking.retention.title')}
                  aria-invalid={retentionN >= 7 && retentionN <= 730 ? undefined : true}
                  onChange={(e) => setRetention(e.target.value)}
                />
                <span>{t(locale, 'settings.tracking.retention.unit')}</span>
              </label>
              <small>{retentionApprox(locale, retentionDays)}</small>
            </Row>
          </div>
        </section>

        <div className={s.save}>
          <button type="submit" className={`${ui.btn} ${ui.lg}`} disabled={pending}>
            {t(locale, 'settings.save')}
          </button>
          {state.saved && !pending ? (
            <span className={s.saved} role="status">
              {t(locale, 'settings.saved')}
            </span>
          ) : null}
        </div>
        {state.error ? (
          <p className={ui.err} role="alert">
            {state.error}
          </p>
        ) : null}
      </div>

      <aside>
        <h2 className={ui.h4}>{t(locale, 'settings.record.title')}</h2>
        <div className={`${ui.panel} ${s.what}`}>
          <p className={s.lead}>{recording.lead}</p>
          <ul>
            {recording.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <p className={`${s.lead} ${s.never}`}>{recording.never}</p>
          <ul>
            {recording.neverItems.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <p className={s.foot}>{recording.foot}</p>
        </div>
      </aside>
    </form>
  );
}

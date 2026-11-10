'use client';

import { useActionState, useEffect, useMemo, useState, useTransition, type ReactNode } from 'react';
import { t, type IsoWeekday, type Locale, type TrackingSettings } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Segmented } from '@/components/Segmented';
import { Select } from '@/components/Select';
import { Sheet } from '@/components/Sheet';
import { Toast } from '@/components/Toast';
import { bold } from '../../(auth)/fields';
import { cityOf, clockIn } from '../../(auth)/signup/timezones';
import { FormError, FormProblem } from '../ActionForm';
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

/** A sheet of the settings: its title, a line of help, then its controls. */
function Group({
  id,
  title,
  sub,
  children,
}: {
  id: string;
  title: string;
  sub?: string;
  children: ReactNode;
}) {
  return (
    <Sheet aria-labelledby={id}>
      <header className={ui.sheetHead}>
        <h2 className={ui.sheetTitle} id={id}>
          {title}
        </h2>
        {sub ? <p className={ui.sheetSub}>{sub}</p> : null}
      </header>
      {children}
    </Sheet>
  );
}

/** One tracking setting: what it is and what it means on the left, its control on the right. */
function Row({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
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

/** A whole number with its unit after it ("5 min", "183 jours"), in the kit's field box. */
function Unit({
  name,
  value,
  min,
  max,
  unit,
  label,
  wide = false,
  onChange,
}: {
  name: string;
  value: string;
  min: number;
  max: number;
  unit: string;
  label: string;
  wide?: boolean;
  onChange: (value: string) => void;
}) {
  const n = toNumber(value);
  return (
    <label className={s.unit} data-invalid={n >= min && n <= max ? undefined : 'true'}>
      <input
        name={name}
        type="number"
        min={min}
        max={max}
        value={value}
        className={wide ? s.wide : undefined}
        aria-label={label}
        aria-invalid={n >= min && n <= max ? undefined : true}
        onChange={(e) => onChange(e.target.value)}
      />
      <span>{unit}</span>
    </label>
  );
}

/**
 * The whole Settings screen as one form, so the right-hand summary and the schedule strip can
 * follow what is being typed. Nothing is saved until the button; the server action validates again.
 * A save is confirmed by the kit's toast; a refused one is said beside the button.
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

  // Each save that went through shows the toast again (a new key re-announces it).
  const [seen, setSeen] = useState(state);
  const [toast, setToast] = useState(0);
  if (seen !== state) {
    setSeen(state);
    setToast(state.saved ? toast + 1 : 0);
  }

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
    <>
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
        <div className={ui.main}>
          <Group id="settings-company" title={t(locale, 'settings.company.title')}>
            <div className={s.co}>
              <Field
                id="company-name"
                name="name"
                label={t(locale, 'settings.company.name')}
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
              />
              <Select
                id="company-timezone"
                name="timezone"
                className={s.zone}
                label={t(locale, 'settings.company.timezone')}
                value={timezone}
                hint={tzHint}
                onChange={(e) => setTimezone(e.target.value)}
              >
                {zoneOptions}
              </Select>
            </div>
          </Group>

          <Group
            id="settings-schedule"
            title={t(locale, 'settings.schedule.title')}
            sub={t(locale, 'settings.schedule.sub')}
          >
            <div className={s.sched}>
              <div className={s.ctrls}>
                <div className={s.daysField}>
                  <span className={s.groupLabel} id="days-label">
                    {t(locale, 'settings.schedule.days')}
                  </span>
                  <div className={s.days} role="group" aria-labelledby="days-label">
                    {DAYS.map((d) => (
                      <span key={d} className={s.day}>
                        <input
                          className={s.dayBox}
                          type="checkbox"
                          id={`day-${d}`}
                          name="day"
                          value={d}
                          checked={days.includes(d)}
                          aria-label={dayName(locale, d, 'long')}
                          onChange={(e) =>
                            setDays(e.target.checked ? [...days, d] : days.filter((x) => x !== d))
                          }
                        />
                        <label htmlFor={`day-${d}`} title={dayName(locale, d, 'long')}>
                          {dayName(locale, d, 'short')}
                        </label>
                      </span>
                    ))}
                  </div>
                </div>
                <Field
                  id="schedule-start"
                  name="start"
                  className={s.tm}
                  label={t(locale, 'settings.schedule.start')}
                  value={start}
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="09:00"
                  maxLength={5}
                  aria-invalid={startMinute === null ? true : undefined}
                  aria-describedby={startMinute === null ? 'schedule-time-error' : undefined}
                  onChange={(e) => setStart(e.target.value)}
                />
                <div className={s.endField}>
                  <Field
                    id="schedule-end"
                    name="end"
                    className={s.tm}
                    label={t(locale, 'settings.schedule.end')}
                    value={end}
                    inputMode="numeric"
                    autoComplete="off"
                    placeholder="18:00"
                    maxLength={5}
                    aria-invalid={endMinute === null ? true : undefined}
                    aria-describedby={endMinute === null ? 'schedule-time-error' : undefined}
                    onChange={(e) => setEnd(e.target.value)}
                  />
                  {drawable && summary.night ? (
                    <span className={s.next}>{t(locale, 'settings.schedule.nextDay')}</span>
                  ) : null}
                </div>
              </div>
              {timeInvalid ? (
                <FormError id="schedule-time-error">{t(locale, 'settings.error.time')}</FormError>
              ) : null}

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
              {rules.length > 0 && drawable ? (
                <ul className={s.rules}>
                  {rules.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              ) : (
                <p className={s.schedHint}>{t(locale, 'settings.schedule.hint')}</p>
              )}
            </div>
          </Group>

          <Group
            id="settings-tracking"
            title={t(locale, 'settings.tracking.title')}
            sub={t(locale, 'settings.tracking.sub')}
          >
            <Row
              title={t(locale, 'settings.tracking.screenshots.title')}
              hint={t(locale, 'settings.tracking.screenshots.hint')}
            >
              <Segmented
                name="screenshots"
                value={shots}
                onChange={setShots}
                label={t(locale, 'settings.tracking.screenshots.title')}
                items={[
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
              <Segmented
                name="blur"
                value={blur}
                onChange={setBlur}
                label={t(locale, 'settings.tracking.blur.title')}
                items={onOff}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.idle.title')}
              hint={t(locale, 'settings.tracking.idle.hint')}
            >
              <Unit
                name="idle"
                value={idle}
                min={1}
                max={60}
                unit={t(locale, 'settings.tracking.idle.unit')}
                label={t(locale, 'settings.tracking.idle.title')}
                onChange={setIdle}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.titles.title')}
              hint={t(locale, 'settings.tracking.titles.hint')}
            >
              <Segmented
                name="titles"
                value={titles}
                onChange={setTitles}
                label={t(locale, 'settings.tracking.titles.title')}
                items={onOff}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.urls.title')}
              hint={t(locale, 'settings.tracking.urls.hint')}
            >
              <Segmented
                name="urls"
                value={urls}
                onChange={setUrls}
                label={t(locale, 'settings.tracking.urls.title')}
                items={onOff}
              />
            </Row>
            <Row
              title={t(locale, 'settings.tracking.retention.title')}
              hint={t(locale, 'settings.tracking.retention.hint')}
            >
              <Unit
                name="retention"
                value={retention}
                min={7}
                max={730}
                wide
                unit={t(locale, 'settings.tracking.retention.unit')}
                label={t(locale, 'settings.tracking.retention.title')}
                onChange={setRetention}
              />
              <small>{retentionApprox(locale, retentionDays)}</small>
            </Row>
          </Group>

          <div className={s.save}>
            <Button type="submit" variant="primary" className={s.saveButton} disabled={pending}>
              {t(locale, 'settings.save')}
            </Button>
            {state.error ? <FormProblem>{state.error}</FormProblem> : null}
          </div>
        </div>

        <aside className={ui.side}>
          <Group id="settings-record" title={t(locale, 'settings.record.title')}>
            <div className={s.what}>
              <p className={s.lead}>{recording.lead}</p>
              <ul>
                {recording.items.map((item) => (
                  <li key={item}>
                    <Icon name="check" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
              <p className={s.never}>{recording.never}</p>
              <ul>
                {recording.neverItems.map((item) => (
                  <li key={item}>
                    <Icon name="x" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
              <p className={s.foot}>{recording.foot}</p>
            </div>
          </Group>
        </aside>
      </form>
      {toast > 0 ? <Toast key={toast} message={t(locale, 'settings.saved')} onClose={() => setToast(0)} /> : null}
    </>
  );
}

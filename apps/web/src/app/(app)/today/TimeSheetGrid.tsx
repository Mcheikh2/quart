import type { CSSProperties } from 'react';
import { formatClock, formatDuration, formatPercent, t, type Locale } from '@quart/shared';
import { Icon } from '@/components/Icon';
import { PERSON_PILL } from '@/components/StatusPill';
import type { Board, BoardRow } from '@/server/board';
import { FilteredRow, FilterStatus } from './TodayFilter';
import {
  axisHours,
  axisPct,
  hourTicks,
  isLowActivity,
  noteText,
  nowPct,
  quarterTicks,
  rowNote,
  rowSummary,
  spanBox,
  statusLabel,
  type Axis,
  type RowNote,
} from './view';
import s from './today.module.css';

interface Props {
  board: Board;
  locale: Locale;
  viewerMembershipId: string;
  /** The current instant: the now-line is drawn where it falls on the axis. */
  now: string | null;
  /** Ruled but empty rows under the people, for a company nobody has joined yet. */
  blankRows?: number;
  /** The viewer's own day only (an employee): names the scroller after it. */
  self?: boolean;
}

const pct = (n: number) => `${n}%`;
/** A 1 px mark at `n` %, kept inside the track at both ends. */
const mark = (n: number) => `calc(${n}% - ${n / 100}px)`;

/**
 * The time card (a-today.png): a ruler of quarter-hours over one line per person, with their
 * bars, screenshot ticks, hours and activity, and the now-line across.
 *
 * The drawing is hidden from screen readers. They get the time once, then a list with one
 * sentence per person (name, team, status, note, worked time, activity). Rows the filters leave
 * out are hidden (TodayFilter.tsx).
 *
 * On a narrow screen the card scrolls sideways inside its sheet. The scroller is a named region
 * and a tab stop, so a keyboard can scroll it (Safari never focuses a scroller by itself) and a
 * screen reader knows what it is; its focus ring is drawn inside it, since the sheet clips.
 */
export function TimeSheetGrid({
  board,
  locale,
  viewerMembershipId,
  now,
  blankRows = 0,
  self = false,
}: Props) {
  const { axis, timezone } = board;
  const at = nowPct(axis, now);
  const nowClock = at !== null && now !== null ? formatClock(now, timezone) : null;
  const style = { '--hours': axisHours(axis), ...(at !== null && { '--now': pct(at) }) } as CSSProperties;
  return (
    <div className={s.frame} data-frame="true">
      <div
        className={s.scroll}
        role="region"
        aria-label={t(locale, self ? 'today.scroll.self' : 'today.scroll.team')}
        tabIndex={0}
      >
        <div className={s.grid} style={style} data-now={at !== null ? 'true' : undefined}>
          <div className={s.thead} aria-hidden="true">
            <div className={s.th}>{t(locale, 'today.columns.person')}</div>
            <div className={s.ruler} data-ruler>
              {quarterTicks(axis, timezone).map((tick) => (
                <i key={tick.pct} className={s.tick} data-tick={tick.kind} style={{ left: mark(tick.pct) }} />
              ))}
              {hourTicks(axis, timezone, now).map((tick) => (
                <span
                  key={tick.pct}
                  className={s.hourLabel}
                  data-label
                  data-edge={tick.pct === 0 ? 'start' : tick.pct === 100 ? 'end' : undefined}
                  style={{ left: pct(tick.pct) }}
                >
                  {tick.label}
                </span>
              ))}
              {nowClock && (
                <>
                  <i className={s.nowMark} />
                  <span className={s.flag} data-flag>
                    {nowClock}
                  </span>
                </>
              )}
            </div>
            <div className={s.th} data-align="end">
              {t(locale, 'today.columns.hours')}
            </div>
            <div className={s.th} data-align="end">
              {t(locale, 'today.columns.activity')}
            </div>
          </div>
          {nowClock && <p className={s.srOnly}>{t(locale, 'today.a11y.now', { time: nowClock })}</p>}
          <ul className={s.rows}>
            {board.rows.map((row) => {
              const note = rowNote(row, viewerMembershipId);
              return (
                <FilteredRow
                  key={row.membershipId}
                  rowId={row.membershipId}
                  className={s.row}
                  data-attn={note?.kind === 'late' ? 'true' : undefined}
                >
                  <Row
                    row={row}
                    note={note}
                    axis={axis}
                    timezone={timezone}
                    locale={locale}
                    viewerMembershipId={viewerMembershipId}
                  />
                </FilteredRow>
              );
            })}
          </ul>
          <FilterStatus locale={locale} />
          {Array.from({ length: blankRows }, (_, i) => (
            <div key={i} className={s.row} aria-hidden="true">
              <div />
              <div className={s.track} />
              <div />
              <div />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Row({
  row,
  note,
  axis,
  timezone,
  locale,
  viewerMembershipId,
}: {
  row: BoardRow;
  note: RowNote | null;
  axis: Axis;
  timezone: string;
  locale: Locale;
  viewerMembershipId: string;
}) {
  const team = row.teams.length ? row.teams.join(', ') : t(locale, 'today.noTeam');
  const low = row.activity !== null && isLowActivity(row.activity);
  return (
    <>
      <span className={s.srOnly}>
        {rowSummary(locale, row, { timezone, viewerMembershipId })}
      </span>
      <div className={s.who} aria-hidden="true">
        <span className={s.glyph} title={statusLabel(locale, row.status)}>
          <Icon name={PERSON_PILL[row.status].icon} />
        </span>
        <b className={s.name}>{row.name}</b>
        <span className={s.team} title={team}>
          {team}
        </span>
      </div>
      <div className={s.track} aria-hidden="true">
        {row.segments.map((seg) => {
          const box = spanBox(axis, seg.start, seg.end);
          return (
            <i
              key={seg.start}
              className={s.seg}
              data-seg={seg.kind}
              style={{ left: pct(box.left), width: pct(box.width) }}
            />
          );
        })}
        {row.screenshotTimes.map((taken, i) => (
          <i
            key={`${i}-${taken}`}
            className={s.shot}
            data-shot
            style={{ left: mark(axisPct(axis, taken)) }}
          />
        ))}
        {note && (
          <span className={s.lane} style={{ '--at': pct(axisPct(axis, note.at)) } as CSSProperties}>
            <span className={s.note} data-note={note.kind}>
              {noteText(locale, note, timezone)}
            </span>
          </span>
        )}
      </div>
      <div className={s.hours} aria-hidden="true">
        <b data-hours>{formatDuration(locale, row.workedSeconds)}</b>
      </div>
      <div className={s.activity} aria-hidden="true" data-activity data-low={low ? 'true' : undefined}>
        {row.activity === null ? (
          <b className={s.none}>{'–'}</b>
        ) : (
          <>
            <b>{formatPercent(locale, row.activity)}</b>
            <span className={s.meter} data-meter>
              <i style={{ width: pct(Math.round(row.activity * 100)) }} />
            </span>
          </>
        )}
      </div>
    </>
  );
}

import type { CSSProperties } from 'react';
import { formatClock, formatDuration, formatPercent, t, type Locale } from '@quart/shared';
import type { Board, BoardRow } from '@/server/board';
import {
  axisHours,
  axisPct,
  hourTicks,
  isLowActivity,
  noteText,
  nowPct,
  rowNote,
  rowSummary,
  spanBox,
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
}

const pct = (n: number) => `${n}%`;

/**
 * The time card: one line per person on the board's axis, with the now-line across.
 *
 * The drawing is hidden from screen readers. They get the time once, then a list with one
 * sentence per person (name, team, status, note, worked time, activity).
 */
export function TimeSheetGrid({ board, locale, viewerMembershipId, now, blankRows = 0 }: Props) {
  const { axis, timezone } = board;
  const at = nowPct(axis, now);
  const nowClock = at !== null && now !== null ? formatClock(now, timezone) : null;
  return (
    <div className={s.grid} style={{ '--hours': axisHours(axis) } as CSSProperties}>
      <div className={`${s.row} ${s.scale}`} aria-hidden="true">
        <div />
        <div className={s.track}>
          {hourTicks(axis, timezone, now).map((tick) => (
            <span key={tick.pct} style={{ left: pct(tick.pct) }}>
              {tick.label}
            </span>
          ))}
        </div>
        <div />
      </div>
      {nowClock && <p className={s.srOnly}>{t(locale, 'today.a11y.now', { time: nowClock })}</p>}
      <ul className={s.rows}>
        {board.rows.map((row) => (
          <Row
            key={row.membershipId}
            row={row}
            axis={axis}
            timezone={timezone}
            locale={locale}
            viewerMembershipId={viewerMembershipId}
          />
        ))}
      </ul>
      {Array.from({ length: blankRows }, (_, i) => (
        <div key={i} className={s.row} aria-hidden="true">
          <div />
          <div className={s.track} />
          <div />
        </div>
      ))}
      {nowClock && (
        <div className={s.now} style={{ '--at': at! / 100 } as CSSProperties} aria-hidden="true">
          <em>{nowClock}</em>
        </div>
      )}
    </div>
  );
}

const NOTE_CLASS: Record<RowNote['kind'], string | undefined> = {
  late: s.warn,
  start: s.start,
  stopped: s.after,
};

function Row({
  row,
  axis,
  timezone,
  locale,
  viewerMembershipId,
}: {
  row: BoardRow;
  axis: Axis;
  timezone: string;
  locale: Locale;
  viewerMembershipId: string;
}) {
  const team = row.teams.length ? row.teams.join(', ') : t(locale, 'today.noTeam');
  const note = rowNote(row, viewerMembershipId);
  return (
    <li className={s.row}>
      <span className={s.srOnly}>
        {rowSummary(locale, row, { timezone, viewerMembershipId })}
      </span>
      <div className={s.who} aria-hidden="true">
        <b title={row.name}>{row.name}</b>
        <span title={team}>{team}</span>
      </div>
      <div className={s.track} aria-hidden="true">
        {row.segments.map((seg) => {
          const box = spanBox(axis, seg.start, seg.end);
          return (
            <i
              key={seg.start}
              className={`${s.seg} ${seg.kind === 'idle' ? s.idle : s.work}`}
              style={{ left: pct(box.left), width: pct(box.width) }}
            />
          );
        })}
        {row.screenshotTimes.map((taken, i) => (
          <b key={`${i}-${taken}`} className={s.shot} style={{ left: pct(axisPct(axis, taken)) }} />
        ))}
        {note && (
          <span className={s.lane} style={{ '--at': pct(axisPct(axis, note.at)) } as CSSProperties}>
            <span className={[s.note, NOTE_CLASS[note.kind]].filter(Boolean).join(' ')}>
              {noteText(locale, note, timezone)}
            </span>
          </span>
        )}
      </div>
      <div className={s.tot} aria-hidden="true">
        <b>{formatDuration(locale, row.workedSeconds)}</b>
        {row.activity === null ? (
          <small>&nbsp;</small>
        ) : (
          <small className={isLowActivity(row.activity) ? s.low : undefined}>
            {t(locale, 'today.activity', { value: formatPercent(locale, row.activity) })}
          </small>
        )}
      </div>
    </li>
  );
}

/** What the marks mean. Manual time arrives with Plan 4 but is already part of the key. */
export function Legend({ locale }: { locale: Locale }) {
  return (
    <ul className={s.legend}>
      <li>
        <i className={s.work} aria-hidden="true" />
        {t(locale, 'legend.work')}
      </li>
      <li>
        <i className={s.idle} aria-hidden="true" />
        {t(locale, 'legend.idle')}
      </li>
      <li>
        <i className={s.keyManual} aria-hidden="true" />
        {t(locale, 'legend.manual')}
      </li>
      <li>
        <i className={s.keyShot} aria-hidden="true" />
        {t(locale, 'legend.screenshot')}
      </li>
    </ul>
  );
}

import type { CSSProperties } from 'react';
import {
  formatClock,
  formatDuration,
  formatPercent,
  t,
  type Locale,
  type MessageKey,
} from '@quart/shared';
import type { Board, BoardRow } from '@/server/board';
import {
  axisHours,
  axisPct,
  hourTicks,
  isLowActivity,
  nowPct,
  rowNote,
  spanBox,
  type Axis,
  type RowNote,
} from './view';
import s from './today.module.css';

interface Props {
  board: Board;
  locale: Locale;
  viewerMembershipId: string;
  /** The current instant, when the board is today's: draws the now-line. */
  now: string | null;
  /** Ruled but empty rows under the people, for a company nobody has joined yet. */
  blankRows?: number;
}

const pct = (n: number) => `${n}%`;

/** The time card: one line per person on the board's axis, with the now-line across. */
export function TimeSheetGrid({ board, locale, viewerMembershipId, now, blankRows = 0 }: Props) {
  const { axis, timezone } = board;
  const at = nowPct(axis, now);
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
      {board.rows.map((row) => (
        <Row
          key={row.membershipId}
          row={row}
          axis={axis}
          timezone={timezone}
          locale={locale}
          note={rowNote(row, viewerMembershipId)}
        />
      ))}
      {Array.from({ length: blankRows }, (_, i) => (
        <div key={i} className={s.row} aria-hidden="true">
          <div />
          <div className={s.track} />
          <div />
        </div>
      ))}
      {at !== null && now !== null && (
        <div className={s.now} style={{ '--at': at / 100 } as CSSProperties}>
          <em>{formatClock(now, timezone)}</em>
        </div>
      )}
    </div>
  );
}

const NOTE_TEXT: Record<RowNote['kind'], MessageKey> = {
  late: 'today.lateNote',
  start: 'today.startNote',
  stopped: 'today.stoppedNote',
};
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
  note,
}: {
  row: BoardRow;
  axis: Axis;
  timezone: string;
  locale: Locale;
  note: RowNote | null;
}) {
  const team = row.teams.length ? row.teams.join(', ') : t(locale, 'today.noTeam');
  return (
    <div className={s.row}>
      <div className={s.who}>
        <b title={row.name}>{row.name}</b>
        <span title={team}>{team}</span>
      </div>
      <div className={s.track}>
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
              {t(locale, NOTE_TEXT[note.kind], { time: formatClock(note.at, timezone) })}
            </span>
          </span>
        )}
      </div>
      <div className={s.tot}>
        <b>{formatDuration(locale, row.workedSeconds)}</b>
        {row.activity === null ? (
          <small>&nbsp;</small>
        ) : (
          <small className={isLowActivity(row.activity) ? s.low : undefined}>
            {t(locale, 'today.activity', { value: formatPercent(locale, row.activity) })}
          </small>
        )}
      </div>
    </div>
  );
}

/** What the marks mean. Manual time arrives with Plan 4 but is already part of the key. */
export function Legend({ locale }: { locale: Locale }) {
  return (
    <ul className={s.legend}>
      <li>
        <i className={s.work} />
        {t(locale, 'legend.work')}
      </li>
      <li>
        <i className={s.idle} />
        {t(locale, 'legend.idle')}
      </li>
      <li>
        <i className={s.keyManual} />
        {t(locale, 'legend.manual')}
      </li>
      <li>
        <i className={s.keyShot} />
        {t(locale, 'legend.screenshot')}
      </li>
    </ul>
  );
}

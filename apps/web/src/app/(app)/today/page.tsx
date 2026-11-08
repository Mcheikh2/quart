import type { Metadata } from 'next';
import Link from 'next/link';
import { formatLongDate, t } from '@quart/shared';
import { getBoard } from '@/server/board';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { roleCan } from '@/server/permissions';
import { requireWebViewer } from '@/server/web-session';
import { getCompanyName } from '../data';
import { AutoRefresh } from './AutoRefresh';
import { Legend, TimeSheetGrid } from './TimeSheetGrid';
import { TodoList } from './TodoList';
import { boardDay, buildSummary, earlierShiftLink, isAlone, todayIn } from './view';
import s from './today.module.css';

/** Ruled lines under the owner's own row while nobody else has joined. */
const BLANK_ROWS = 3;

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'nav.today') };
}

/**
 * Today (design A, "Time clock"). Managers see everyone they may see and the To do list;
 * employees see their own line only (getBoard scopes it) and no To do list.
 *
 * `?day=YYYY-MM-DD` shows one of the last seven days instead (a night shift still running after
 * midnight lives on the day it started); anything else shows today.
 */
export default async function TodayPage({
  searchParams,
}: {
  searchParams: Promise<{ day?: string | string[] }>;
}) {
  const viewer = await requireWebViewer();
  const { locale } = viewer;
  const now = new Date();
  const day = boardDay((await searchParams).day, now, viewer.timezone);
  const isToday = day === todayIn(now, viewer.timezone);
  const board = await getBoard(await getDb(), viewer, { day, now });

  const employee = viewer.role === 'employee';
  const alone = roleCan(viewer.role, 'people.manage') && isAlone(board.rows, viewer.membershipId);
  let lede: string;
  if (alone) {
    lede = t(locale, 'today.empty.lede', { company: await getCompanyName(viewer.companyId) });
  } else if (employee) {
    lede = t(locale, 'today.self');
  } else {
    lede = buildSummary(locale, board.counts);
  }
  const shift = isToday
    ? earlierShiftLink(locale, board.earlierRunningDay, now, viewer.timezone)
    : null;

  return (
    <>
      <div className={s.head}>
        <div>
          <h1 className={s.title}>{formatLongDate(locale, board.day)}</h1>
          <p className={s.lede}>{lede}</p>
          {shift && (
            <p className={s.aside}>
              <Link className={s.shift} href={shift.href}>
                {shift.text}
              </Link>
            </p>
          )}
          {!isToday && (
            <p className={s.aside}>
              <Link href="/today">
                {t(locale, 'today.backToToday')}
              </Link>
            </p>
          )}
        </div>
        <div className={s.switch} role="group" aria-label={t(locale, 'range.label')}>
          <span className={s.on} aria-current="true">
            {t(locale, 'range.day')}
          </span>
          <button type="button" aria-disabled="true" title={t(locale, 'range.soon')}>
            {t(locale, 'range.week')}
          </button>
          <button type="button" aria-disabled="true" title={t(locale, 'range.soon')}>
            {t(locale, 'range.month')}
          </button>
        </div>
      </div>

      <div className={employee ? `${s.body} ${s.solo}` : s.body}>
        <div>
          <div className={s.sheet}>
            <TimeSheetGrid
              board={board}
              locale={locale}
              viewerMembershipId={viewer.membershipId}
              now={now.toISOString()}
              blankRows={alone ? BLANK_ROWS : 0}
            />
            {alone && (
              <div className={s.empty}>
                <p>{t(locale, 'today.empty.body')}</p>
                <div className={s.acts}>
                  <Link className={s.btn} href="/team">
                    {t(locale, 'today.empty.invite')}
                  </Link>
                  <Link className={`${s.btn} ${s.ghost}`} href="/projects">
                    {t(locale, 'today.empty.createProject')}
                  </Link>
                </div>
              </div>
            )}
          </div>
          <Legend locale={locale} />
        </div>
        {!employee && (
          <TodoList
            items={board.todo}
            total={board.todoTotal}
            locale={locale}
            timezone={board.timezone}
          />
        )}
      </div>

      <AutoRefresh />
    </>
  );
}

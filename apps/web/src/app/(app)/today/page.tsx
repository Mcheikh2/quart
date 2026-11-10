import type { Metadata } from 'next';
import Link from 'next/link';
import { formatLongDate, t } from '@quart/shared';
import { buttonClass } from '@/components/Button';
import { cx } from '@/components/cx';
import { Sheet } from '@/components/Sheet';
import { getBoard } from '@/server/board';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { roleCan } from '@/server/permissions';
import { requireWebViewer } from '@/server/web-session';
import { getCompanyName } from '../data';
import { AutoRefresh } from './AutoRefresh';
import { Legend } from './Legend';
import { TimeSheetGrid } from './TimeSheetGrid';
import { DayControls, FilterControls } from './TodayControls';
import { StatusSummary, TodayFilterProvider } from './TodayFilter';
import { TodoList } from './TodoList';
import {
  MAX_DAYS_BACK,
  boardDay,
  dayHref,
  dayNav,
  earlierShiftLink,
  isAlone,
  todayIn,
} from './view';
import s from './today.module.css';

/** Ruled lines under the owner's own row while nobody else has joined. */
const BLANK_ROWS = 3;

export async function generateMetadata(): Promise<Metadata> {
  return { title: t(await getRequestLocale(), 'nav.today') };
}

/**
 * Today (a-today.png). Managers see everyone they may see, the status counts, the filters and the
 * To do list; employees see their own line only (getBoard scopes it), and no counts, filters or
 * To do list.
 *
 * `?day=YYYY-MM-DD` shows one of the last seven days instead (a night shift still running after
 * midnight lives on the day it started); anything else shows today. The day steps link there.
 */
export default async function TodayPage({
  searchParams,
}: {
  searchParams: Promise<{ day?: string | string[] }>;
}) {
  const viewer = await requireWebViewer();
  const { locale } = viewer;
  const now = new Date();
  const today = todayIn(now, viewer.timezone);
  const day = boardDay((await searchParams).day, now, viewer.timezone);
  const board = await getBoard(await getDb(), viewer, { day, now });
  const nav = dayNav(board.day, today, MAX_DAYS_BACK);

  const employee = viewer.role === 'employee';
  const alone = roleCan(viewer.role, 'people.manage') && isAlone(board.rows, viewer.membershipId);
  // the counts and the filters are about other people
  const team = !employee && !alone;
  let lede: string | null = null;
  if (alone) {
    lede = t(locale, 'today.empty.lede', { company: await getCompanyName(viewer.companyId) });
  } else if (employee) {
    lede = t(locale, 'today.self');
  }
  const shift = nav.isToday
    ? earlierShiftLink(locale, board.earlierRunningDay, now, viewer.timezone)
    : null;
  // The filters read names, teams, statuses, hours and activity: the drawings stay on the server.
  const filterable = board.rows.map((r) => ({ ...r, segments: [], screenshotTimes: [] }));

  return (
    <TodayFilterProvider rows={filterable} locale={locale}>
      <div className={s.page}>
        <div className={s.head}>
          <div className={s.headText}>
            <h1 className={s.title}>{formatLongDate(locale, board.day)}</h1>
            {team ? <StatusSummary locale={locale} /> : <p className={s.lede}>{lede}</p>}
            {shift && (
              <p className={s.aside}>
                <Link className={s.shift} href={shift.href}>
                  {shift.text}
                </Link>
              </p>
            )}
          </div>
          <DayControls
            locale={locale}
            prevHref={nav.prev && dayHref(nav.prev, today)}
            nextHref={nav.next && dayHref(nav.next, today)}
            todayHref={dayHref(today, today)}
            isToday={nav.isToday}
          />
        </div>

        <div className={s.tools}>
          {team && <FilterControls locale={locale} />}
          <Legend locale={locale} />
        </div>

        <div className={cx(s.body, employee && s.solo)}>
          <Sheet as="div" className={s.day}>
            <div className={s.scroll}>
              <TimeSheetGrid
                board={board}
                locale={locale}
                viewerMembershipId={viewer.membershipId}
                now={now.toISOString()}
                blankRows={alone ? BLANK_ROWS : 0}
              />
            </div>
            {alone && (
              <div className={s.empty}>
                <p>{t(locale, 'today.empty.body')}</p>
                <div className={s.acts}>
                  <Link className={buttonClass('primary')} href="/team">
                    {t(locale, 'today.empty.invite')}
                  </Link>
                  <Link className={buttonClass('secondary')} href="/projects">
                    {t(locale, 'today.empty.createProject')}
                  </Link>
                </div>
              </div>
            )}
          </Sheet>
          {!employee && (
            <TodoList
              items={board.todo}
              total={board.todoTotal}
              locale={locale}
              timezone={board.timezone}
            />
          )}
        </div>
      </div>

      <AutoRefresh />
    </TodayFilterProvider>
  );
}

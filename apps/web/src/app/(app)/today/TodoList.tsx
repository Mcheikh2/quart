import { formatClock, formatPercent, t, type Locale } from '@quart/shared';
import { Icon } from '@/components/Icon';
import type { TodoItem } from '@/server/board';
import { LowActivityChart } from './LowActivityChart';
import { rich } from './rich';
import { formatSince, todoMore } from './view';
import s from './today.module.css';

/**
 * "À traiter" (a-today.png): people who haven't clocked in, and low activity over the last two
 * hours, with its chart. The board sends the first few items; `total` counts them all, for the
 * count beside the title and the "et 2 autres" line. Nothing here acts: no reminder, no approval.
 */
export function TodoList({
  items,
  total,
  locale,
  timezone,
}: {
  items: TodoItem[];
  total: number;
  locale: Locale;
  timezone: string;
}) {
  const more = todoMore(locale, items.length, total);
  return (
    <aside className={s.todo} aria-labelledby="todo-title">
      <header className={s.todoHead}>
        <h2 className={s.todoTitle} id="todo-title">
          {t(locale, 'today.todo')}
          {/* a space, so the heading reads "À traiter 2", not "À traiter2" */}
          {total > 0 && <> <span className={s.count}>{total}</span></>}
        </h2>
      </header>
      {items.length === 0 ? (
        <p className={s.todoNone}>{t(locale, 'today.todoEmpty')}</p>
      ) : (
        <ul className={s.todos}>
          {items.map((item) => (
            <li key={`${item.kind}-${item.membershipId}`} className={s.item}>
              <Todo item={item} locale={locale} timezone={timezone} />
            </li>
          ))}
        </ul>
      )}
      {more && <p className={s.todoMore}>{more}</p>}
    </aside>
  );
}

function Todo({ item, locale, timezone }: { item: TodoItem; locale: Locale; timezone: string }) {
  const name = <b>{item.name}</b>;
  if (item.kind === 'late') {
    return (
      <>
        <Icon name="triangle" className={s.itemGlyph} />
        <div>
          <p>{rich(t(locale, 'today.todoLate'), { name })}</p>
          <p className={s.meta}>
            {t(locale, 'today.todoLateDetail', { time: formatClock(item.expectedStart, timezone) })}
          </p>
        </div>
      </>
    );
  }
  return (
    <>
      <Icon name="half" className={`${s.itemGlyph} ${s.lowGlyph}`} />
      <div>
        <p>
          {rich(t(locale, 'today.todoLow'), {
            name,
            activity: formatPercent(locale, item.activity),
            since: formatSince(locale, item.sinceMinutes),
          })}
        </p>
        <p className={s.meta}>
          {t(locale, 'today.todoTeamAverage', { value: formatPercent(locale, item.teamActivity) })}
        </p>
        <LowActivityChart
          locale={locale}
          name={item.name}
          activity={item.activity}
          teamActivity={item.teamActivity}
        />
      </div>
    </>
  );
}

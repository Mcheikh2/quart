import { Fragment, type ReactNode } from 'react';
import { formatClock, formatPercent, t, type Locale } from '@quart/shared';
import type { TodoItem } from '@/server/board';
import { fillParts, formatSince, todoMore } from './view';
import s from './today.module.css';

/**
 * "À traiter": people who haven't clocked in, and low activity over the last two hours. The
 * board sends the first few items; `total` counts them all, for the "et 2 autres" line.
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
    <aside aria-labelledby="todo-title">
      <h2 className={s.todoTitle} id="todo-title">
        {t(locale, 'today.todo')}
      </h2>
      {items.length === 0 ? (
        <p className={s.todoNone}>{t(locale, 'today.todoEmpty')}</p>
      ) : (
        <ul className={s.todos}>
          {items.map((item) => (
            <li key={`${item.kind}-${item.membershipId}`} className={`${s.todo} ${s.alert}`}>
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
        <p>{rich(t(locale, 'today.todoLate'), { name })}</p>
        <small>
          {t(locale, 'today.todoLateDetail', { time: formatClock(item.expectedStart, timezone) })}
        </small>
      </>
    );
  }
  return (
    <>
      <p>
        {rich(t(locale, 'today.todoLow'), {
          name,
          activity: formatPercent(locale, item.activity),
          since: formatSince(locale, item.sinceMinutes),
        })}
      </p>
      <small>
        {t(locale, 'today.todoTeamAverage', { value: formatPercent(locale, item.teamActivity) })}
      </small>
    </>
  );
}

/** A message with React nodes in its placeholders. */
function rich(template: string, vars: Record<string, ReactNode>): ReactNode {
  return fillParts(template, vars).map((part, i) => <Fragment key={i}>{part}</Fragment>);
}

import type { HTMLAttributes, ReactNode, TdHTMLAttributes } from 'react';
import { cx } from './cx';
import s from './Table.module.css';

export interface TableProps {
  /** The table's name for assistive tech (a visually hidden caption). */
  label: string;
  /** The header row(s): `<Table.Row>` of `<Table.Cell header="col">`. */
  head?: ReactNode;
  /** The body rows. */
  children: ReactNode;
  /** Styles the `<table>` (its columns, or a minimum width before it scrolls). */
  className?: string;
}

export interface TableRowProps extends HTMLAttributes<HTMLTableRowElement> {
  /** The row open in a side panel: wash with a cobalt edge, and `aria-current` for assistive tech. */
  selected?: boolean;
}

export interface TableCellProps extends Omit<TdHTMLAttributes<HTMLTableCellElement>, 'align' | 'scope'> {
  /** A header cell: of its column (in the head) or of its row (the row's name). */
  header?: 'col' | 'row';
  /** `end` for numbers. */
  align?: 'start' | 'end';
}

/**
 * A table on a sheet, as in the super-admin mockup: 56 px rows split by 1 px rules, steel column
 * heads. On a narrow screen it scrolls sideways inside its sheet. The scroller is a region named
 * `label` and a tab stop, so a keyboard can scroll it (Safari never focuses a scroller by itself),
 * as Today's time card is; its focus ring is drawn inside, above the cells.
 */
export function Table({ label, head, children, className }: TableProps) {
  return (
    <div className={s.frame}>
      <div className={s.sheet} role="region" aria-label={label} tabIndex={0}>
        <table className={cx(s.table, className)}>
          <caption className={s.caption}>{label}</caption>
          {head && <thead>{head}</thead>}
          <tbody>{children}</tbody>
        </table>
      </div>
    </div>
  );
}

function Row({ selected, className, ...rest }: TableRowProps) {
  return (
    <tr
      {...rest}
      className={cx(s.row, className)}
      data-selected={selected ? 'true' : undefined}
      aria-current={selected ? true : rest['aria-current']}
    />
  );
}

function Cell({ header, align = 'start', className, ...rest }: TableCellProps) {
  const props = { ...rest, className: cx(s.cell, className), 'data-align': align === 'end' ? 'end' : undefined };
  return header ? <th scope={header} {...props} /> : <td {...props} />;
}

Table.Row = Row;
Table.Cell = Cell;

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
 * heads. It scrolls sideways inside its sheet on a narrow screen.
 */
export function Table({ label, head, children }: TableProps) {
  return (
    <div className={s.sheet}>
      <table className={s.table}>
        <caption className={s.caption}>{label}</caption>
        {head && <thead>{head}</thead>}
        <tbody>{children}</tbody>
      </table>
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

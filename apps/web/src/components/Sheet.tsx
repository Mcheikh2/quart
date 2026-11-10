import type { HTMLAttributes, ReactNode } from 'react';
import { cx } from './cx';
import s from './Sheet.module.css';

export interface SheetProps extends HTMLAttributes<HTMLElement> {
  children: ReactNode;
  /** `section` (the default) for a titled region; `div` for a plain surface. */
  as?: 'section' | 'div';
  /** 20 px of padding inside. */
  padded?: boolean;
}

/** A flat white sheet on the frost page: 1 px rule, 10 px radius, no shadow. */
export function Sheet({ children, as: Tag = 'section', padded = false, className, ...rest }: SheetProps) {
  return (
    <Tag {...rest} className={cx(s.sheet, className)} data-padded={padded ? 'true' : undefined}>
      {children}
    </Tag>
  );
}

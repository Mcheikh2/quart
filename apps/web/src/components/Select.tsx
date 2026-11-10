import { useId, type ReactNode, type SelectHTMLAttributes } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';
import s from './Select.module.css';

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  /** Shown above. Without one, give the select an `aria-label`. */
  label?: string;
  /** The choices. Without them, the children are the select's content (`<optgroup>`s, say). */
  options?: Array<{ value: string; label: string }>;
  /** Help shown under the select, as in Field. It may hold markup (a time in bold, say). */
  hint?: ReactNode;
  /** What is wrong with the choice; marks the select invalid. */
  error?: string;
}

/**
 * A native select in the kit's field box, with a chevron. The hint and error are tied to it by id
 * (`<id>-hint`, `<id>-error`), as in Field. `className` styles the wrapper (label, box and
 * messages: set its width there); every other prop goes to the `<select>`.
 */
export function Select({ label, options, hint, error, id, className, children, ...select }: SelectProps) {
  const auto = useId();
  const selectId = id ?? auto;
  const hintId = hint ? `${selectId}-hint` : undefined;
  const errorId = error ? `${selectId}-error` : undefined;
  const describedBy = [select['aria-describedby'], hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cx(s.field, className)}>
      {label && (
        <label className={s.label} htmlFor={selectId}>
          {label}
        </label>
      )}
      <span className={s.box}>
        <select
          {...select}
          id={selectId}
          className={s.select}
          aria-invalid={error ? true : select['aria-invalid']}
          aria-describedby={describedBy}
        >
          {options
            ? options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))
            : children}
        </select>
        <Icon name="chevron-down" className={s.chevron} />
      </span>
      {hint && (
        <p id={hintId} className={s.hint}>
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className={s.error} role="alert">
          <Icon name="triangle" className={s.errorMark} />
          {error}
        </p>
      )}
    </div>
  );
}

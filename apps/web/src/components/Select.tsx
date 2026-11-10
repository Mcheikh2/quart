import { useId, type SelectHTMLAttributes } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';
import s from './Select.module.css';

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  /** Shown above. Without one, give the select an `aria-label`. */
  label?: string;
  options: Array<{ value: string; label: string }>;
}

/**
 * A native select in the kit's field box, with a chevron. `className` styles the wrapper (label and
 * box: set its width there); every other prop goes to the `<select>`.
 */
export function Select({ label, options, id, className, ...select }: SelectProps) {
  const auto = useId();
  const selectId = id ?? auto;
  return (
    <div className={cx(s.field, className)}>
      {label && (
        <label className={s.label} htmlFor={selectId}>
          {label}
        </label>
      )}
      <span className={s.box}>
        <select {...select} id={selectId} className={s.select}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <Icon name="chevron-down" className={s.chevron} />
      </span>
    </div>
  );
}

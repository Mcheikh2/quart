import { useId } from 'react';
import s from './Segmented.module.css';

export interface SegmentedItem {
  value: string;
  label: string;
  disabled?: boolean;
  /** Why it is disabled ("Bientôt"): a tooltip, and read with the option. */
  hint?: string;
}

/**
 * A segmented control (Jour / Semaine / Mois): a radio group named `name`, so it posts with its
 * form. `value` is the option checked at first (uncontrolled: give it a new `key` to reset it).
 */
export function Segmented({
  label,
  items,
  value,
  name,
}: {
  label: string;
  items: SegmentedItem[];
  value: string;
  name: string;
}) {
  const base = useId();
  return (
    <div className={s.seg} role="radiogroup" aria-label={label}>
      {items.map((item, i) => {
        const id = `${base}-${i}`;
        const hintId = item.hint ? `${id}-hint` : undefined;
        return (
          <span key={item.value} className={s.item}>
            <input
              className={s.radio}
              type="radio"
              id={id}
              name={name}
              value={item.value}
              defaultChecked={item.value === value}
              disabled={item.disabled}
              aria-describedby={hintId}
            />
            <label className={s.label} htmlFor={id} title={item.hint}>
              {item.label}
            </label>
            {item.hint && (
              <span id={hintId} className={s.hint}>
                {item.hint}
              </span>
            )}
          </span>
        );
      })}
    </div>
  );
}

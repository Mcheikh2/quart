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
 * `onChange` tells a client owner which option was just chosen (a summary that follows it, say);
 * `full` stretches the group across its row, the options sharing the width.
 */
export function Segmented({
  label,
  items,
  value,
  name,
  onChange,
  full = false,
}: {
  label: string;
  items: SegmentedItem[];
  value: string;
  name: string;
  onChange?: (value: string) => void;
  full?: boolean;
}) {
  const base = useId();
  return (
    <div className={s.seg} role="radiogroup" aria-label={label} data-full={full ? 'true' : undefined}>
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
              onChange={onChange ? (e) => e.currentTarget.checked && onChange(item.value) : undefined}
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

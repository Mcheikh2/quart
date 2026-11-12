import { useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import s from './Field.module.css';

export interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
  /** Help shown under the input, always. */
  hint?: string;
  /** What is wrong with the value; marks the input invalid. */
  error?: string;
  /** A leading icon inside the box (search, for instance). */
  icon?: IconName;
  /** Keep the label for assistive tech only, where the context names the box (a search box). */
  labelHidden?: boolean;
  /** A control at the end of the box, after the input (a "show password" toggle, for instance). */
  end?: ReactNode;
}

/**
 * A labelled text input. The label, hint and error are tied to the input by id
 * (`aria-describedby`), and an error sets `aria-invalid`. `className` styles the wrapper (label,
 * box and messages: set its width there); every other prop goes to the `<input>`.
 */
export function Field({ label, hint, error, icon, labelHidden, end, id, className, ...input }: FieldProps) {
  const auto = useId();
  const inputId = id ?? auto;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const describedBy = [input['aria-describedby'], hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cx(s.field, className)} data-label-hidden={labelHidden ? 'true' : undefined}>
      <label className={s.label} htmlFor={inputId}>
        {label}
      </label>
      <span className={s.box} data-invalid={error ? 'true' : undefined}>
        {icon && <Icon name={icon} className={s.icon} />}
        <input
          {...input}
          id={inputId}
          className={s.input}
          aria-invalid={error ? true : input['aria-invalid']}
          aria-describedby={describedBy}
        />
        {end}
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

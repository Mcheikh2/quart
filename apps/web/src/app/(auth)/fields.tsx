import type { ReactNode } from 'react';
import type { FieldName } from '@/server/auth-flows';
import type { FormState } from './form-state';
import s from './auth.module.css';

/** The error for one field, if the last submit reported one there. */
export function fieldError(state: FormState, name: FieldName): string | undefined {
  return state.field === name ? state.error : undefined;
}

/** The error for the whole form: one with no field, or one whose field this form does not render. */
export function formError(state: FormState, rendered: FieldName[]): string | undefined {
  return !state.field || !rendered.includes(state.field) ? state.error : undefined;
}

export function Field({
  id,
  label,
  error,
  hint,
  children,
}: {
  id: string;
  label: ReactNode;
  error?: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={s.field}>
      <label className={s.lbl} htmlFor={id}>
        {label}
      </label>
      {children}
      {error ? (
        <p className={s.err} id={`${id}-msg`} role="alert">
          {error}
        </p>
      ) : hint ? (
        <span className={s.hint} id={`${id}-msg`}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}

/** aria wiring shared by every input that can show a message under it. */
export function describe(id: string, error: string | undefined, hasHint = false) {
  return {
    'aria-invalid': error ? (true as const) : undefined,
    'aria-describedby': error || hasHint ? `${id}-msg` : undefined,
  };
}

/** Splits a translated template and wraps the named placeholders in <b>. */
export function bold(template: string, parts: Record<string, string>): ReactNode[] {
  const names = Object.keys(parts)
    .map((n) => `\\{${n}\\}`)
    .join('|');
  return template.split(new RegExp(`(${names})`)).map((piece, i) => {
    const m = /^\{(\w+)\}$/.exec(piece);
    return m?.[1] && m[1] in parts ? <b key={i}>{parts[m[1]]}</b> : piece;
  });
}

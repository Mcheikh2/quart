import type { ReactNode } from 'react';
import { Icon, type IconName } from '@/components/Icon';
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

/**
 * A problem with the whole form or the link: a vermilion wash with the triangle (or another icon,
 * such as the lock for a locked sign-in). `alert` makes it a live region, for an error that
 * appears after a submit; `id` lets a field point at it (`aria-describedby`).
 */
export function Problem({
  children,
  alert = false,
  icon = 'triangle',
  id,
  tone = 'problem',
}: {
  children: ReactNode;
  alert?: boolean;
  icon?: IconName;
  id?: string;
  /** `neutral`: a note, not a problem (a code resent; "Terminer"'s note): frost and ink, a status. */
  tone?: 'problem' | 'neutral';
}) {
  const neutral = tone === 'neutral';
  return (
    <p
      id={id}
      className={s.problem}
      role={alert ? (neutral ? 'status' : 'alert') : undefined}
      data-icon={icon === 'triangle' ? undefined : 'line'}
      data-tone={neutral ? 'neutral' : undefined}
    >
      <Icon name={icon} className={s.problemMark} />
      <span>{children}</span>
    </p>
  );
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

'use client';

import { useActionState, type ReactNode } from 'react';
import { Icon } from '@/components/Icon';
import type { ActionState } from './action';
import s from './ui.module.css';

/**
 * A form posting to a server action. The action's translated error shows under the fields, in the
 * kit's error style (the triangle, then the message); on success the page is re-rendered by the
 * action itself (revalidatePath or redirect).
 */
export function ActionForm({
  action,
  className,
  children,
}: {
  action: (form: FormData) => Promise<ActionState>;
  className?: string;
  children: ReactNode;
}) {
  const [state, run] = useActionState<ActionState, FormData>((_prev, form) => action(form), {});
  return (
    <form action={run} className={className} noValidate>
      {children}
      {state.error ? <FormError>{state.error}</FormError> : null}
    </form>
  );
}

/**
 * A refusal of the whole form (the invite panel's, the settings' save): a vermilion wash with the
 * triangle, above or beside the button, announced when it appears.
 */
export function FormProblem({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p className={s.problem} id={id} role="alert">
      <Icon name="triangle" />
      <span>{children}</span>
    </p>
  );
}

/** The kit's error line, announced when it appears: under a control or an inline form. */
export function FormError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p className={s.err} id={id} role="alert">
      <Icon name="triangle" className={s.errMark} />
      <span>{children}</span>
    </p>
  );
}

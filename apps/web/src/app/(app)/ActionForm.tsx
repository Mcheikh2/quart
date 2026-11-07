'use client';

import { useActionState, type ReactNode } from 'react';
import type { ActionState } from './action';
import s from './ui.module.css';

/**
 * A form posting to a server action. The action's translated error shows under the fields; on
 * success the page is re-rendered by the action itself (revalidatePath or redirect).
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
      {state.error ? (
        <p className={s.err} role="alert">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}

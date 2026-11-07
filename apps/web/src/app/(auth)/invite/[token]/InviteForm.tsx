'use client';

import { useActionState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Field, describe, fieldError, formError } from '../../fields';
import type { FormState } from '../../form-state';
import s from '../../auth.module.css';

/** `action` is acceptInviteAction already bound to this page's token. */
export function InviteForm({
  locale,
  company,
  action: boundAction,
}: {
  locale: Locale;
  company: string;
  action: (prev: FormState, form: FormData) => Promise<FormState>;
}) {
  const [state, action, pending] = useActionState<FormState, FormData>(boundAction, {});
  const nameError = fieldError(state, 'name');
  const passwordError = fieldError(state, 'password');
  const topError = formError(state, ['name', 'password']);

  return (
    <form action={action} noValidate>
      <Field id="name" label={t(locale, 'auth.invite.name')} error={nameError}>
        <input
          id="name"
          name="name"
          className={s.inp}
          autoComplete="name"
          placeholder={t(locale, 'auth.invite.namePlaceholder')}
          defaultValue={state.values?.name}
          {...describe('name', nameError)}
        />
      </Field>
      <Field
        id="password"
        label={t(locale, 'auth.invite.password')}
        error={passwordError}
        hint={t(locale, 'auth.signup.passwordHint')}
      >
        <input
          id="password"
          name="password"
          type="password"
          className={s.inp}
          autoComplete="new-password"
          {...describe('password', passwordError, true)}
        />
      </Field>
      {topError ? (
        <p className={s.err} role="alert">
          {topError}
        </p>
      ) : null}
      <button className={s.submit} type="submit" disabled={pending}>
        {t(locale, 'auth.invite.submit', { company })}
      </button>
    </form>
  );
}

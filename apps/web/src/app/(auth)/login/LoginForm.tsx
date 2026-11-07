'use client';

import { useActionState } from 'react';
import { t, type Locale } from '@quart/shared';
import { loginAction } from '../actions';
import { Field, describe, fieldError, formError } from '../fields';
import type { FormState } from '../form-state';
import s from '../auth.module.css';

export function LoginForm({ locale }: { locale: Locale }) {
  const [state, action, pending] = useActionState<FormState, FormData>(loginAction, {});
  const passwordError = fieldError(state, 'password') ?? formError(state, ['password']);

  return (
    <form action={action} noValidate>
      <Field id="email" label={t(locale, 'auth.login.email')}>
        <input
          id="email"
          name="email"
          type="email"
          className={s.inp}
          autoComplete="email"
          placeholder={t(locale, 'auth.login.emailPlaceholder')}
          defaultValue={state.values?.email}
          autoFocus={!state.error}
        />
      </Field>
      <Field id="password" label={t(locale, 'auth.login.password')} error={passwordError}>
        <input
          id="password"
          name="password"
          type="password"
          className={s.inp}
          autoComplete="current-password"
          autoFocus={Boolean(state.error)}
          {...describe('password', passwordError)}
        />
      </Field>
      <button className={s.submit} type="submit" disabled={pending}>
        {t(locale, 'auth.login.submit')}
      </button>
    </form>
  );
}

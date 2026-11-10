'use client';

import { useActionState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { loginAction } from '../actions';
import { fieldError, formError } from '../fields';
import type { FormState } from '../form-state';
import s from '../auth.module.css';

export function LoginForm({ locale }: { locale: Locale }) {
  const [state, action, pending] = useActionState<FormState, FormData>(loginAction, {});
  const passwordError = fieldError(state, 'password') ?? formError(state, ['password']);

  return (
    <form className={s.form} action={action} noValidate>
      <Field
        id="email"
        name="email"
        type="email"
        label={t(locale, 'auth.login.email')}
        autoComplete="email"
        placeholder={t(locale, 'auth.login.emailPlaceholder')}
        defaultValue={state.values?.email}
        autoFocus={!state.error}
      />
      <Field
        id="password"
        name="password"
        type="password"
        label={t(locale, 'auth.login.password')}
        autoComplete="current-password"
        autoFocus={Boolean(state.error)}
        error={passwordError}
      />
      <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'auth.login.submit')}
      </Button>
    </form>
  );
}

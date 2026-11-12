'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Problem } from '../../(auth)/fields';
import auth from '../../(auth)/auth.module.css';
import a from '../admin.module.css';
import type { AdminLoginState } from '../form-state';
import { adminLoginAction } from './actions';

/**
 * Email and password, then "Continuer" (the password only opens the second step). A wrong password
 * or a lock shows under the password; the address stays, the password is cleared and focused.
 */
export function AdminLoginForm({ locale }: { locale: Locale }) {
  const [state, action, pending] = useActionState<AdminLoginState, FormData>(adminLoginAction, {});
  const [shown, setShown] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  // After a failure, back to the (cleared) password, however the form was sent: a clicked button
  // is disabled while the action runs, which drops the focus; `autoFocus` only acts on mount.
  useEffect(() => {
    if (!state.error) return;
    const password = form.current?.elements.namedItem('password');
    if (password instanceof HTMLInputElement) password.focus();
  }, [state]);

  return (
    <form ref={form} className={auth.form} action={action} noValidate>
      <Field
        id="email"
        name="email"
        type="email"
        icon="mail"
        label={t(locale, 'auth.login.email')}
        autoComplete="username"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={t(locale, 'admin.login.emailPlaceholder')}
        defaultValue={state.values?.email}
        autoFocus={!state.error}
      />
      <Field
        id="password"
        name="password"
        type={shown ? 'text' : 'password'}
        icon="key"
        label={t(locale, 'auth.login.password')}
        autoComplete="current-password"
        autoFocus={Boolean(state.error)}
        aria-invalid={state.error ? true : undefined}
        aria-describedby={state.error ? 'login-problem' : undefined}
        end={
          <button
            type="button"
            className={a.reveal}
            aria-label={t(locale, 'admin.login.showPassword')}
            aria-pressed={shown}
            onClick={() => setShown((v) => !v)}
          >
            <Icon name={shown ? 'eye-off' : 'eye'} />
          </button>
        }
      />
      {state.error && (
        <Problem alert id="login-problem" icon={state.locked ? 'lock' : 'triangle'}>
          {state.error}
        </Problem>
      )}
      <Button className={auth.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'admin.login.submit')}
      </Button>
    </form>
  );
}

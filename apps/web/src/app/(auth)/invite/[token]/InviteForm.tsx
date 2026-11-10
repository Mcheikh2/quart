'use client';

import { useActionState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { Problem, fieldError, formError } from '../../fields';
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
    <form className={s.form} action={action} noValidate>
      <Field
        id="name"
        name="name"
        label={t(locale, 'auth.invite.name')}
        autoComplete="name"
        placeholder={t(locale, 'auth.invite.namePlaceholder')}
        defaultValue={state.values?.name}
        error={nameError}
      />
      <Field
        id="password"
        name="password"
        type="password"
        label={t(locale, 'auth.invite.password')}
        autoComplete="new-password"
        // the rule or what broke it, not both: they say the same thing
        hint={passwordError ? undefined : t(locale, 'auth.signup.passwordHint')}
        error={passwordError}
      />
      {topError ? <Problem alert>{topError}</Problem> : null}
      <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'auth.invite.submit', { company })}
      </Button>
    </form>
  );
}

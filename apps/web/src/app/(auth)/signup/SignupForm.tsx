'use client';

import { useActionState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { Segmented } from '@/components/Segmented';
import type { FieldName } from '@/server/auth-flows';
import { signUpAction } from '../actions';
import { Problem, fieldError, formError } from '../fields';
import type { FormState } from '../form-state';
import { TimezoneField } from './TimezoneField';
import { DEFAULT_ZONE } from './timezones';
import s from '../auth.module.css';

const SIGNUP_FIELDS: FieldName[] = ['companyName', 'ownerName', 'email', 'password', 'timezone'];

/** Each language in its own name, whatever the page's language. */
const LANGUAGES = [
  { value: 'fr', label: 'Français' },
  { value: 'en', label: 'English' },
];

export function SignupForm({ locale, nowIso }: { locale: Locale; nowIso: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(signUpAction, {});
  const v = state.values ?? {};
  const err = (name: Parameters<typeof fieldError>[1]) => fieldError(state, name);
  const choice = v.locale === 'fr' || v.locale === 'en' ? v.locale : locale;
  const topError = formError(state, SIGNUP_FIELDS);

  return (
    <form className={s.form} action={action} noValidate>
      <Field
        id="companyName"
        name="companyName"
        label={t(locale, 'auth.signup.company')}
        autoComplete="organization"
        defaultValue={v.companyName}
        error={err('companyName')}
      />
      <Field
        id="ownerName"
        name="ownerName"
        label={t(locale, 'auth.signup.name')}
        autoComplete="name"
        defaultValue={v.ownerName}
        error={err('ownerName')}
      />
      <Field
        id="email"
        name="email"
        type="email"
        label={t(locale, 'auth.signup.email')}
        autoComplete="email"
        defaultValue={v.email}
        error={err('email')}
      />
      <Field
        id="password"
        name="password"
        type="password"
        label={t(locale, 'auth.signup.password')}
        autoComplete="new-password"
        // the rule or what broke it, not both: they say the same thing
        hint={err('password') ? undefined : t(locale, 'auth.signup.passwordHint')}
        error={err('password')}
      />
      <TimezoneField
        label={t(locale, 'auth.signup.timezone')}
        hintTemplate={t(locale, 'auth.signup.timezoneHint', { time: '{time}', city: '{city}' })}
        error={err('timezone')}
        chosen={v.timezone}
        defaultZone={DEFAULT_ZONE}
        nowIso={nowIso}
      />
      <div className={s.group}>
        <span className={s.groupLabel}>{t(locale, 'auth.signup.language')}</span>
        <Segmented label={t(locale, 'auth.signup.language')} name="locale" value={choice} items={LANGUAGES} />
      </div>
      {topError ? <Problem alert>{topError}</Problem> : null}
      <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'auth.signup.submit')}
      </Button>
    </form>
  );
}

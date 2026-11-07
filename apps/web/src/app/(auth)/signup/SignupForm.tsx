'use client';

import { useActionState } from 'react';
import { t, type Locale } from '@quart/shared';
import type { FieldName } from '@/server/auth-flows';
import { signUpAction } from '../actions';
import { Field, describe, fieldError, formError } from '../fields';
import type { FormState } from '../form-state';
import { TimezoneField } from './TimezoneField';
import { DEFAULT_ZONE } from './timezones';
import s from '../auth.module.css';

const SIGNUP_FIELDS: FieldName[] = ['companyName', 'ownerName', 'email', 'password', 'timezone'];

export function SignupForm({ locale, nowIso }: { locale: Locale; nowIso: string }) {
  const [state, action, pending] = useActionState<FormState, FormData>(signUpAction, {});
  const v = state.values ?? {};
  const err = (name: Parameters<typeof fieldError>[1]) => fieldError(state, name);
  const choice = v.locale === 'fr' || v.locale === 'en' ? v.locale : locale;

  return (
    <form action={action} noValidate>
      <Field id="companyName" label={t(locale, 'auth.signup.company')} error={err('companyName')}>
        <input
          id="companyName"
          name="companyName"
          className={s.inp}
          autoComplete="organization"
          defaultValue={v.companyName}
          {...describe('companyName', err('companyName'))}
        />
      </Field>
      <Field id="ownerName" label={t(locale, 'auth.signup.name')} error={err('ownerName')}>
        <input
          id="ownerName"
          name="ownerName"
          className={s.inp}
          autoComplete="name"
          defaultValue={v.ownerName}
          {...describe('ownerName', err('ownerName'))}
        />
      </Field>
      <Field id="email" label={t(locale, 'auth.signup.email')} error={err('email')}>
        <input
          id="email"
          name="email"
          type="email"
          className={s.inp}
          autoComplete="email"
          defaultValue={v.email}
          {...describe('email', err('email'))}
        />
      </Field>
      <Field
        id="password"
        label={t(locale, 'auth.signup.password')}
        error={err('password')}
        hint={t(locale, 'auth.signup.passwordHint')}
      >
        <input
          id="password"
          name="password"
          type="password"
          className={s.inp}
          autoComplete="new-password"
          {...describe('password', err('password'), true)}
        />
      </Field>
      <TimezoneField
        label={t(locale, 'auth.signup.timezone')}
        hintTemplate={t(locale, 'auth.signup.timezoneHint', { time: '{time}', city: '{city}' })}
        error={err('timezone')}
        chosen={v.timezone}
        defaultZone={DEFAULT_ZONE}
        nowIso={nowIso}
      />
      <div className={s.group} role="radiogroup" aria-labelledby="language-label">
        <span className={s.lbl} id="language-label">
          {t(locale, 'auth.signup.language')}
        </span>
        <div className={s.switch}>
          <label className={s.opt}>
            <input type="radio" name="locale" value="fr" defaultChecked={choice === 'fr'} />
            <span>Français</span>
          </label>
          <label className={s.opt}>
            <input type="radio" name="locale" value="en" defaultChecked={choice === 'en'} />
            <span>English</span>
          </label>
        </div>
      </div>
      {formError(state, SIGNUP_FIELDS) ? (
        <p className={s.err} role="alert">
          {formError(state, SIGNUP_FIELDS)}
        </p>
      ) : null}
      <button className={s.submit} type="submit" disabled={pending}>
        {t(locale, 'auth.signup.submit')}
      </button>
    </form>
  );
}

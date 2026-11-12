'use client';

/**
 * "Terminer la création de votre entreprise" (Plan 3C Task 3; clerk-screens.html "finish"): a
 * Clerk account with no Quart company. The sign-up's company step again, without a password (Clerk
 * has it) and with the account's verified address read-only; prefilled from the interrupted
 * sign-up when there is one. The same button as the sign-up: the trial starts here.
 */
import { useActionState, useEffect, useRef } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { Segmented } from '@/components/Segmented';
import { completeSignupAction } from '../actions';
import { Problem, fieldError, formError } from '../fields';
import type { FormState } from '../form-state';
import { Verified } from '../flow-ui';
import { TimezoneField } from '../signup/TimezoneField';
import { DEFAULT_ZONE } from '../signup/timezones';
import s from '../auth.module.css';

const LANGUAGES = [
  { value: 'fr', label: 'Français' },
  { value: 'en', label: 'English' },
];

export interface FinishDraft {
  companyName: string;
  ownerName: string;
  timezone: string | null;
  locale: Locale | null;
}

export function FinishForm({
  locale,
  email,
  draft,
  nowIso,
}: {
  locale: Locale;
  /** The account's verified address. */
  email: string;
  /** What the interrupted sign-up left, or null (nothing to bring back). */
  draft: FinishDraft | null;
  nowIso: string;
}) {
  const [state, action, pending] = useActionState<FormState, FormData>(completeSignupAction, {});
  const form = useRef<HTMLFormElement>(null);
  // after a refused submit, back to the field it was about
  useEffect(() => {
    if (!state.error || !state.field) return;
    const el = form.current?.elements.namedItem(state.field);
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) el.focus();
  }, [state]);
  const v = state.values ?? {};
  const err = (name: Parameters<typeof fieldError>[1]) => fieldError(state, name);
  const kept = (name: 'companyName' | 'ownerName') => v[name] ?? draft?.[name] ?? '';
  const chosenLocale = v.locale === 'fr' || v.locale === 'en' ? v.locale : (draft?.locale ?? locale);
  const topError = formError(state, ['companyName', 'ownerName', 'timezone']);

  return (
    <form ref={form} className={s.form} action={action} noValidate>
      <Field
        id="email"
        label={t(locale, 'auth.finish.email')}
        className={s.readOnly}
        value={email}
        readOnly
        end={<Verified locale={locale} />}
      />
      <Field
        id="companyName"
        name="companyName"
        label={t(locale, 'auth.signup.company')}
        autoComplete="organization"
        defaultValue={kept('companyName')}
        error={err('companyName')}
        autoFocus={!draft?.companyName || Boolean(err('companyName'))}
      />
      <Field
        id="ownerName"
        name="ownerName"
        label={t(locale, 'auth.signup.name')}
        autoComplete="name"
        defaultValue={kept('ownerName')}
        error={err('ownerName')}
      />
      <TimezoneField
        label={t(locale, 'auth.signup.timezone')}
        hintTemplate={t(locale, 'auth.signup.timezoneHint', { time: '{time}', city: '{city}' })}
        draftHintTemplate={draft?.timezone ? t(locale, 'auth.finish.timezoneHint', { time: '{time}', city: '{city}' }) : undefined}
        error={err('timezone')}
        chosen={v.timezone ?? draft?.timezone ?? undefined}
        defaultZone={DEFAULT_ZONE}
        nowIso={nowIso}
      />
      <div className={s.group}>
        <span className={s.groupLabel}>{t(locale, 'auth.signup.language')}</span>
        <Segmented label={t(locale, 'auth.signup.language')} name="locale" value={chosenLocale} items={LANGUAGES} />
      </div>
      {topError ? <Problem alert>{topError}</Problem> : null}
      <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'auth.signup.submit')}
      </Button>
    </form>
  );
}

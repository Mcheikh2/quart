'use client';

/**
 * The sign-up on Clerk (Plan 3C Task 3): the approved form, now creating a Clerk sign-up with the
 * email and password, its company fields kept in the sign-up's `unsafeMetadata` (`companyName`,
 * `ownerName`, `timezone`, `locale`), then the email code (`/verify-email`). Nothing is created in
 * Quart until the code is right. Clerk's bot check renders under the button (`#clerk-captcha`).
 * "Modifier l'e-mail" comes back here with `edit`, and everything typed before (but the password)
 * is put back.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { Segmented } from '@/components/Segmented';
import { isValidEmail } from '@/server/email';
import { clerkErrorMessage } from '../clerk-errors';
import { useFlows, useNavigate } from '../clerk-flows';
import { Problem } from '../fields';
import { ClerkCaptcha, useRefocus } from '../flow-ui';
import { TimezoneField } from './TimezoneField';
import { DEFAULT_ZONE } from './timezones';
import s from '../auth.module.css';

/** Each language in its own name, whatever the page's language. */
const LANGUAGES = [
  { value: 'fr', label: 'Français' },
  { value: 'en', label: 'English' },
];

export const MIN_PASSWORD = 10;

type Field = 'companyName' | 'ownerName' | 'email' | 'password' | 'timezone';
interface Shown {
  message: string;
  field?: Field;
}

/** Whether the browser knows the zone (the server checks again when the company is made). */
export function isZone(zone: string): boolean {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const text = (form: HTMLFormElement, name: string) => {
  const v = new FormData(form).get(name);
  return typeof v === 'string' ? v : '';
};

export function SignupForm({ locale, nowIso, edit = false }: { locale: Locale; nowIso: string; edit?: boolean }) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [error, setError] = useState<Shown | null>(null);
  const [pending, setPending] = useState(false);
  const [kept, setKept] = useState<Record<string, string>>({});
  const form = useRef<HTMLFormElement>(null);
  const err = (name: Field) => (error?.field === name ? error.message : undefined);
  const choice = kept.locale === 'fr' || kept.locale === 'en' ? kept.locale : locale;

  // "Modifier l'e-mail": the sign-up in progress, back in the form
  useEffect(() => {
    if (!edit) return;
    let live = true;
    flows.signUp
      .state()
      .then((state) => {
        if (!live || !state) return;
        const m = state.unsafeMetadata;
        const str = (v: unknown) => (typeof v === 'string' ? v : '');
        setKept({
          companyName: str(m.companyName),
          ownerName: str(m.ownerName),
          email: state.emailAddress,
          timezone: str(m.timezone),
          locale: str(m.locale),
        });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [edit, flows]);

  const refocus = useRefocus(form);
  const fail = (shown: Shown) => {
    setError(shown);
    if (shown.field) refocus(shown.field, shown.field === 'password');
  };

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = e.currentTarget;
    const companyName = text(f, 'companyName').trim();
    const ownerName = text(f, 'ownerName').trim();
    const emailAddress = text(f, 'email').trim();
    const password = text(f, 'password');
    const timezone = text(f, 'timezone');
    const chosen = text(f, 'locale');
    if (!companyName) return fail({ field: 'companyName', message: t(locale, 'auth.error.companyName') });
    if (!ownerName) return fail({ field: 'ownerName', message: t(locale, 'auth.error.name') });
    if (!isValidEmail(emailAddress)) return fail({ field: 'email', message: t(locale, 'auth.error.email') });
    if (password.length < MIN_PASSWORD) return fail({ field: 'password', message: t(locale, 'auth.error.password') });
    if (!isZone(timezone)) return fail({ field: 'timezone', message: t(locale, 'auth.error.timezone') });

    setPending(true);
    const res = await flows.signUp.start({
      emailAddress,
      password,
      unsafeMetadata: { companyName, ownerName, timezone, locale: chosen === 'en' ? 'en' : chosen === 'fr' ? 'fr' : locale },
    });
    setPending(false);
    if (!res.ok) {
      const shown = clerkErrorMessage(res.error, 'signUp', locale);
      return fail(shown.field === 'code' ? { message: shown.message } : (shown as Shown));
    }
    navigate('/verify-email');
  }

  const topError = error && !error.field ? error.message : undefined;

  return (
    <form
      ref={form}
      // a new form once the sign-up in progress is back, so the fields show it
      key={kept.email ?? 'new'}
      className={s.form}
      onSubmit={onSubmit}
      noValidate
    >
      <Field
        id="companyName"
        name="companyName"
        label={t(locale, 'auth.signup.company')}
        autoComplete="organization"
        defaultValue={kept.companyName}
        error={err('companyName')}
      />
      <Field
        id="ownerName"
        name="ownerName"
        label={t(locale, 'auth.signup.name')}
        autoComplete="name"
        defaultValue={kept.ownerName}
        error={err('ownerName')}
      />
      <Field
        id="email"
        name="email"
        type="email"
        label={t(locale, 'auth.signup.email')}
        autoComplete="email"
        defaultValue={kept.email}
        error={err('email')}
        autoFocus={edit}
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
        chosen={kept.timezone || undefined}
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
      <ClerkCaptcha />
    </form>
  );
}

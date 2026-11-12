'use client';

/**
 * Accepting an invitation on Clerk (Plan 3C Task 3, spec §5.1).
 *
 * - `InviteForm`, signed out: the approved form (name, password) makes a Clerk sign-up for the
 *   invited address, which can't be changed, then the email code ("Vérifier et rejoindre
 *   {company}"). Clerk's bot check renders under the button.
 * - `InviteAcceptForm`, signed in to Clerk with no Quart user yet: the name only (Clerk has the
 *   password), then the membership, for an account whose VERIFIED address is the invited one.
 */
import { useActionState, useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { clerkErrorMessage } from '../../clerk-errors';
import { useFlows, useNavigate } from '../../clerk-flows';
import { Problem, fieldError, formError } from '../../fields';
import type { FormState } from '../../form-state';
import { ClerkCaptcha, useRefocus } from '../../flow-ui';
import { MIN_PASSWORD } from '../../signup/SignupForm';
import s from '../../auth.module.css';

interface Shown {
  message: string;
  field?: 'name' | 'password';
}

export function InviteForm({
  locale,
  company,
  token,
  email,
}: {
  locale: Locale;
  company: string;
  token: string;
  /** The invited address: the Clerk account is made for it, and only it. */
  email: string;
}) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [error, setError] = useState<Shown | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  const refocus = useRefocus(form);
  const fail = (shown: Shown) => {
    setError(shown);
    if (shown.field) refocus(shown.field, shown.field === 'password');
  };

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const name = String(data.get('name') ?? '').trim();
    const password = String(data.get('password') ?? '');
    if (!name) return fail({ field: 'name', message: t(locale, 'auth.error.name') });
    if (password.length < MIN_PASSWORD) return fail({ field: 'password', message: t(locale, 'auth.error.password') });
    setPending(true);
    const res = await flows.signUp.start({ emailAddress: email, password, unsafeMetadata: { ownerName: name, locale } });
    setPending(false);
    if (!res.ok) {
      const shown = clerkErrorMessage(res.error, 'signUp', locale);
      // the address is the invitation's: anything about it is the whole form's
      return fail(shown.field === 'password' ? { field: 'password', message: shown.message } : { message: shown.message });
    }
    navigate(`/verify-email?invite=${encodeURIComponent(token)}`);
  }

  const topError = error && !error.field ? error.message : undefined;
  return (
    <form ref={form} className={s.form} onSubmit={onSubmit} noValidate>
      <Field
        id="name"
        name="name"
        label={t(locale, 'auth.invite.name')}
        autoComplete="name"
        placeholder={t(locale, 'auth.invite.namePlaceholder')}
        error={error?.field === 'name' ? error.message : undefined}
      />
      <Field
        id="password"
        name="password"
        type="password"
        label={t(locale, 'auth.invite.password')}
        autoComplete="new-password"
        // the rule or what broke it, not both: they say the same thing
        hint={error?.field === 'password' ? undefined : t(locale, 'auth.signup.passwordHint')}
        error={error?.field === 'password' ? error.message : undefined}
      />
      {topError ? <Problem alert>{topError}</Problem> : null}
      <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'auth.invite.submit', { company })}
      </Button>
      <ClerkCaptcha />
    </form>
  );
}

/** Signed in already: the name, then the membership (`action` is bound to the invite, server-side). */
export function InviteAcceptForm({
  locale,
  company,
  name,
  action: boundAction,
}: {
  locale: Locale;
  company: string;
  /** The name the sign-up left, if any. */
  name: string;
  action: (prev: FormState, form: FormData) => Promise<FormState>;
}) {
  const [state, action, pending] = useActionState<FormState, FormData>(boundAction, {});
  const topError = formError(state, ['name']);
  const form = useRef<HTMLFormElement>(null);
  // after a refused name, back to it
  useEffect(() => {
    if (state.field !== 'name') return;
    const el = form.current?.elements.namedItem('name');
    if (el instanceof HTMLInputElement) el.focus();
  }, [state]);
  return (
    <form ref={form} className={s.form} action={action} noValidate>
      <Field
        id="name"
        name="name"
        label={t(locale, 'auth.invite.name')}
        autoComplete="name"
        placeholder={t(locale, 'auth.invite.namePlaceholder')}
        defaultValue={state.values?.name ?? name}
        error={fieldError(state, 'name')}
        autoFocus
      />
      {topError ? <Problem alert>{topError}</Problem> : null}
      <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'auth.invite.submit', { company })}
      </Button>
    </form>
  );
}

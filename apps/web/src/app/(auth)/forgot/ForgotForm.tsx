'use client';

/**
 * "Mot de passe oublié" (Plan 3C Task 3; clerk-screens.html "reset"): the account's email (carried
 * over from the log-in), then Clerk sends the reset code and the code and new password sheet opens
 * (`/reset`). An unknown address is named plainly: the sign-up already says when one is taken.
 */
import { useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { isValidEmail } from '@/server/email';
import { clerkErrorMessage, type ShownError } from '../clerk-errors';
import { useFlows, useNavigate } from '../clerk-flows';
import { Problem } from '../fields';
import { useRefocus } from '../flow-ui';
import s from '../auth.module.css';

export function ForgotForm({ locale, initialEmail = '' }: { locale: Locale; initialEmail?: string }) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  const refocus = useRefocus(form);
  const fail = (shown: ShownError) => {
    setError(shown);
    refocus('email');
  };

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const el = e.currentTarget.elements.namedItem('email');
    const emailAddress = el instanceof HTMLInputElement ? el.value.trim() : '';
    if (!isValidEmail(emailAddress)) return fail({ field: 'email', message: t(locale, 'auth.error.email') });
    setPending(true);
    const res = await flows.reset.start(emailAddress);
    setPending(false);
    if (!res.ok) return fail(clerkErrorMessage(res.error, 'forgot', locale));
    navigate('/reset');
  }

  return (
    <form ref={form} className={s.form} onSubmit={onSubmit} noValidate>
      <Field
        id="email"
        name="email"
        type="email"
        label={t(locale, 'auth.login.email')}
        autoComplete="email"
        placeholder={t(locale, 'auth.login.emailPlaceholder')}
        defaultValue={initialEmail}
        error={error?.field === 'email' ? error.message : undefined}
        autoFocus
      />
      {error && error.field !== 'email' ? (
        <Problem alert icon={error.locked ? 'lock' : 'triangle'}>
          {error.message}
        </Problem>
      ) : null}
      <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
        {t(locale, 'auth.forgot.submit')}
      </Button>
    </form>
  );
}

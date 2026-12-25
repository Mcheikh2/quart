'use client';

/**
 * The log-in on Clerk (Plan 3C Task 3; clerk-screens.html "reset" and "code"): email and password,
 * with "Mot de passe oublié ?" on the password label's line; then, for an account with the
 * authenticator, the code step (the seller's approved sheet without the tag or an expiry), where
 * "Utiliser un code de secours" swaps in a backup code. A new device Clerk wants to check gets an
 * email code on the same sheet. Signed in, the page reloads on `/`, which sends the account to its
 * place, or on `next`, for someone the desktop app sent here.
 */
import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { CodeStep } from '../CodeStep';
import { clerkErrorMessage, type ShownError } from '../clerk-errors';
import { useFlows, useNavigate } from '../clerk-flows';
import { Problem } from '../fields';
import { useRefocus } from '../flow-ui';
import s from '../auth.module.css';

type Step = 'credentials' | 'totp' | 'email';

const value = (form: HTMLFormElement, name: string) => {
  const el = form.elements.namedItem(name);
  return el instanceof HTMLInputElement ? el.value : '';
};

export function LoginForm({
  locale,
  contact = 'contact@quart.app',
  initialEmail = '',
  next,
}: {
  locale: Locale;
  /** The seller's address, for someone with neither phone nor backup codes. */
  contact?: string;
  initialEmail?: string;
  /** Where to go once signed in: `/connect`, already checked by the page (`nextAfterLogin`). */
  next?: string;
}) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('credentials');
  const [email, setEmail] = useState(initialEmail);
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  // Back on the page in the middle of a sign-in (a reload, or a reset that needs the second
  // factor): straight to its code step.
  useEffect(() => {
    let live = true;
    flows.signIn
      .state()
      .then((state) => {
        if (!live || state?.status !== 'needs_second_factor') return;
        setEmail(state.identifier ?? '');
        setStep('totp');
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [flows]);

  const goOn = () => navigate(next ?? '/', { reload: true });
  const refocus = useRefocus(form);
  /** After an error: the message, then the focus (and an emptied value, for a password) in a field. */
  const show = (err: ShownError, focus: string, clear = false) => {
    setError(err);
    refocus(focus, clear);
  };

  async function onCredentials(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const emailAddress = value(e.currentTarget, 'email').trim();
    const password = value(e.currentTarget, 'password');
    setEmail(emailAddress);
    if (!emailAddress || !password) return show({ message: t(locale, 'auth.invalid'), field: 'password' }, 'password', true);
    setPending(true);
    const res = await flows.signIn.password({ emailAddress, password });
    setPending(false);
    if (!res.ok) {
      if (res.error.code === 'session_exists') return goOn();
      const shown = clerkErrorMessage(res.error, 'signIn', locale);
      return shown.field === 'email' ? show(shown, 'email') : show(shown, 'password', true);
    }
    setError(null);
    if (res.status === 'signed_in') return goOn();
    setStep(res.status === 'needs_second_factor' ? 'totp' : 'email');
  }

  async function restart() {
    await flows.signIn.restart();
    setError(null);
    setStep('credentials');
  }

  if (step !== 'credentials') {
    return (
      <CodeStep
        key={step}
        locale={locale}
        email={email}
        start={step}
        contact={contact}
        submit={flows.signIn.secondFactor}
        onDone={goOn}
        onResend={flows.signIn.resendEmailCode}
        restart={
          <button type="button" className={s.inlineLink} onClick={restart}>
            {t(locale, 'auth.code.restart')}
          </button>
        }
      />
    );
  }

  const fieldError = error && !error.locked ? error : null;
  return (
    <>
      <h1 className={s.title}>{t(locale, 'auth.login.title')}</h1>
      <p className={s.lede}>{t(locale, next ? 'auth.connect.loginLede' : 'auth.login.lede')}</p>
      <form ref={form} className={s.form} onSubmit={onCredentials} noValidate>
        <Field
          id="email"
          name="email"
          type="email"
          label={t(locale, 'auth.login.email')}
          autoComplete="email"
          placeholder={t(locale, 'auth.login.emailPlaceholder')}
          defaultValue={email}
          onChange={(e) => setEmail(e.target.value)}
          error={fieldError?.field === 'email' ? fieldError.message : undefined}
          autoFocus={!email}
        />
        <div className={s.labelRow}>
          <Field
            id="password"
            name="password"
            type="password"
            label={t(locale, 'auth.login.password')}
            autoComplete="current-password"
            autoFocus={Boolean(email)}
            error={fieldError && fieldError.field !== 'email' ? fieldError.message : undefined}
          />
          <Link className={s.labelLink} href={email.trim() ? `/forgot?email=${encodeURIComponent(email.trim())}` : '/forgot'}>
            {t(locale, 'auth.login.forgot')}
          </Link>
        </div>
        {error?.locked ? (
          <Problem alert icon="lock">
            {error.message}
          </Problem>
        ) : null}
        <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
          {t(locale, 'auth.login.submit')}
        </Button>
      </form>
    </>
  );
}

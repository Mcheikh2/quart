'use client';

/**
 * The log-in on Clerk (Plan 3C Task 3; clerk-screens.html "reset" and "code"): email and password,
 * with "Mot de passe oublié ?" on the password label's line; then, for an account with the
 * authenticator, the code step (the seller's approved sheet without the tag or an expiry), where
 * "Utiliser un code de secours" swaps in a backup code. A new device Clerk wants to check gets an
 * email code on the same sheet. Signed in, the page reloads on `/`, which sends the account to its
 * place.
 */
import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { cx } from '@/components/cx';
import { clerkErrorMessage, type FlowScreen, type ShownError } from '../clerk-errors';
import { useFlows, useNavigate } from '../clerk-flows';
import { Problem, bold } from '../fields';
import { RESEND_SECONDS, ResendButton, useCountdown, useRefocus } from '../flow-ui';
import s from '../auth.module.css';

type Step = 'credentials' | 'totp' | 'backup' | 'email';

const value = (form: HTMLFormElement, name: string) => {
  const el = form.elements.namedItem(name);
  return el instanceof HTMLInputElement ? el.value : '';
};

export function LoginForm({
  locale,
  contact = 'contact@quart.app',
  initialEmail = '',
}: {
  locale: Locale;
  /** The seller's address, for someone with neither phone nor backup codes. */
  contact?: string;
  initialEmail?: string;
}) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('credentials');
  const [email, setEmail] = useState(initialEmail);
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const resend = useCountdown(RESEND_SECONDS);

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
      if (res.error.code === 'session_exists') return navigate('/', { reload: true });
      const shown = clerkErrorMessage(res.error, 'signIn', locale);
      return shown.field === 'email' ? show(shown, 'email') : show(shown, 'password', true);
    }
    setError(null);
    if (res.status === 'signed_in') return navigate('/', { reload: true });
    if (res.status === 'needs_client_trust') resend.restart();
    setStep(res.status === 'needs_second_factor' ? 'totp' : 'email');
  }

  async function onCode(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const typed = value(e.currentTarget, 'code');
    // backup codes in Clerk's format: spaces and dashes don't count
    const code = step === 'backup' ? typed.replace(/[\s-]/g, '').toLowerCase() : typed.replace(/\s/g, '');
    const strategy = step === 'backup' ? 'backup_code' : step === 'email' ? 'email_code' : 'totp';
    setPending(true);
    const res = await flows.signIn.secondFactor({ strategy, code });
    setPending(false);
    if (res.ok) return navigate('/', { reload: true });
    const screen: FlowScreen = step === 'backup' ? 'backupCode' : step === 'email' ? 'emailCode' : 'totp';
    // the digits stay, so a typo shows; the focus goes back to the field (not a locked one)
    const shown = clerkErrorMessage(res.error, screen, locale);
    if (shown.locked) setError(shown);
    else show(shown, 'code');
  }

  async function restart() {
    await flows.signIn.restart();
    setError(null);
    setStep('credentials');
  }

  if (step === 'credentials') {
    const fieldError = error && !error.locked ? error : null;
    return (
      <>
        <h1 className={s.title}>{t(locale, 'auth.login.title')}</h1>
        <p className={s.lede}>{t(locale, 'auth.login.lede')}</p>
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

  const backup = step === 'backup';
  const byEmail = step === 'email';
  const locked = Boolean(error?.locked);
  return (
    <>
      <h1 className={s.title}>
        {t(locale, byEmail ? 'auth.verify.title' : backup ? 'admin.verify.recoveryTitle' : 'admin.verify.title')}
      </h1>
      <p className={cx(s.lede, byEmail && s.ledeEmail)}>
        {byEmail
          ? bold(t(locale, 'auth.verify.lede', { email: '{email}' }), { email })
          : backup
            ? t(locale, 'auth.code.recoveryLede')
            : t(locale, 'admin.verify.lede', { email })}
      </p>
      <form ref={form} className={s.form} onSubmit={onCode} noValidate>
        <Field
          // a new field for each mode: focused, empty, with its own keyboard and autofill hints
          key={step}
          id="code"
          name="code"
          label={t(locale, backup ? 'admin.verify.recoveryCode' : 'admin.verify.code')}
          className={cx(s.code, backup && s.recovery, locked && s.readOnly)}
          inputMode={backup ? 'text' : 'numeric'}
          autoComplete={backup ? 'off' : 'one-time-code'}
          autoCapitalize="none"
          spellCheck={false}
          maxLength={backup ? 11 : 7}
          placeholder={backup ? undefined : '000 000'}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'code-problem' : undefined}
          readOnly={locked}
          autoFocus
        />
        {error ? (
          <Problem alert id="code-problem" icon={locked ? 'lock' : 'triangle'}>
            {error.message}
          </Problem>
        ) : null}
        <Button className={s.submit} variant="primary" type="submit" disabled={pending || locked}>
          {t(locale, 'admin.verify.submit')}
        </Button>
        {byEmail ? (
          <ResendButton
            locale={locale}
            left={resend.left}
            onResend={async () => {
              const res = await flows.signIn.resendEmailCode();
              if (!res.ok) return setError(clerkErrorMessage(res.error, 'emailCode', locale));
              setError(null);
              resend.restart();
            }}
          />
        ) : locked ? null : (
          // after a lockout the backup codes are locked too: no switch then
          <Button
            variant="ghost"
            icon={backup ? 'phone' : 'key'}
            className={s.swap}
            onClick={() => {
              setError(null);
              setStep(backup ? 'totp' : 'backup');
            }}
          >
            {t(locale, backup ? 'admin.verify.useApp' : 'admin.verify.useRecovery')}
          </Button>
        )}
      </form>
      <p className={s.fineRule}>
        {backup ? (
          <>
            {t(locale, 'auth.code.help', { contact: '{contact}' })
              .split(/(\{contact\})/)
              .map((piece, i) =>
                piece === '{contact}' ? (
                  <a key={i} href={`mailto:${contact}`}>
                    {contact}
                  </a>
                ) : (
                  piece
                ),
              )}
            <br />
          </>
        ) : null}
        {t(locale, 'auth.code.notYou')}{' '}
        <button type="button" className={s.inlineLink} onClick={restart}>
          {t(locale, 'auth.code.restart')}
        </button>
      </p>
    </>
  );
}

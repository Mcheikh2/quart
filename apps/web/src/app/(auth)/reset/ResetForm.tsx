'use client';

/**
 * "Nouveau mot de passe" (Plan 3C Task 3; clerk-screens.html "reset"): the emailed code and the new
 * password on one sheet. The code is checked first; once accepted it locks with "Vérifié", so a
 * refused password (one found in a breach) doesn't mean typing it again. Saving signs the person
 * in (then the code step, for an account with the authenticator) and ends the account's OTHER web
 * sessions; the desktop's device keys are Quart's and stay.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { cx } from '@/components/cx';
import { clerkErrorMessage, type ShownError } from '../clerk-errors';
import { useFlows, useNavigate } from '../clerk-flows';
import { Problem, bold } from '../fields';
import { RESEND_SECONDS, ResendButton, Verified, useCountdown, useRefocus } from '../flow-ui';
import { MIN_PASSWORD } from '../signup/SignupForm';
import s from '../auth.module.css';

export function ResetForm({ locale }: { locale: Locale }) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [verified, setVerified] = useState(false);
  const [code, setCode] = useState('');
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const resend = useCountdown(RESEND_SECONDS);

  // the reset in progress; none: back to "Mot de passe oublié"
  useEffect(() => {
    let live = true;
    flows.signIn
      .state()
      .then((state) => {
        if (!live) return;
        const resetting = state?.firstFactor === 'reset_password_email_code' && state.status === 'needs_first_factor';
        const choosing = state?.status === 'needs_new_password';
        if (!state || !(resetting || choosing)) return navigate('/forgot');
        setEmail(state.identifier ?? '');
        setVerified(choosing);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [flows, navigate]);

  const focus = useRefocus(form);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const els = e.currentTarget.elements;
    const typed = els.namedItem('code');
    const pw = els.namedItem('password');
    const password = pw instanceof HTMLInputElement ? pw.value : '';
    setPending(true);
    try {
      if (!verified) {
        const res = await flows.reset.verifyCode((typed instanceof HTMLInputElement ? typed.value : code).replace(/\s/g, ''));
        if (!res.ok) {
          // the code gets the focus back; the password stays
          setError(clerkErrorMessage(res.error, 'resetCode', locale));
          return focus('code');
        }
        setVerified(true);
      }
      if (password.length < MIN_PASSWORD) {
        setError({ field: 'password', message: t(locale, 'auth.error.password') });
        return focus('password', true);
      }
      const res = await flows.reset.newPassword(password);
      if (!res.ok) {
        setError(clerkErrorMessage(res.error, 'resetPassword', locale));
        return focus('password', true);
      }
      setError(null);
      // the code step (an authenticator) is the log-in's; otherwise signed in
      navigate(res.status === 'needs_second_factor' ? '/login' : '/', { reload: res.status === 'signed_in' });
    } finally {
      setPending(false);
    }
  }

  async function onResend() {
    const res = await flows.reset.resendCode();
    if (!res.ok) return setError(clerkErrorMessage(res.error, 'resetCode', locale));
    setError(null);
    resend.restart();
    focus('code');
  }

  const codeError = error?.field === 'code' ? error.message : undefined;
  const passwordError = error?.field === 'password' ? error.message : undefined;
  return (
    <>
      <h1 className={s.title}>{t(locale, 'auth.reset.title')}</h1>
      {email ? <p className={cx(s.lede, s.ledeEmail)}>{bold(t(locale, 'auth.reset.lede', { email: '{email}' }), { email })}</p> : null}
      <form ref={form} className={s.form} onSubmit={onSubmit} noValidate>
        <Field
          id="code"
          name="code"
          label={t(locale, 'auth.verify.code')}
          className={cx(s.code, verified && s.readOnly)}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={7}
          placeholder="000 000"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          readOnly={verified}
          end={verified ? <Verified locale={locale} /> : undefined}
          error={codeError}
          autoFocus
        />
        <Field
          id="password"
          name="password"
          type="password"
          label={t(locale, 'auth.reset.password')}
          autoComplete="new-password"
          // the rule or what broke it, not both
          hint={passwordError ? undefined : t(locale, 'auth.signup.passwordHint')}
          error={passwordError}
        />
        {error && !error.field ? (
          <Problem alert icon={error.locked ? 'lock' : 'triangle'}>
            {error.message}
          </Problem>
        ) : null}
        <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
          {t(locale, 'auth.reset.submit')}
        </Button>
        {verified ? null : <ResendButton locale={locale} left={resend.left} onResend={onResend} />}
      </form>
      <p className={s.fineRule}>{t(locale, 'auth.reset.others')}</p>
    </>
  );
}

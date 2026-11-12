'use client';

/**
 * The seller's log-in on Clerk (admin-screens.html "signin"; Plan 3C Task 4): email and password,
 * then "Continuer" (the password only opens the second step). For a seller with the authenticator,
 * the seller's code step follows on the same sheet (`CodeStep`), or the emailed code when Clerk
 * checks a new device. Signed in, the page reloads on /admin, which sends the seller on: the seller
 * area, or the authenticator's setup for a first sign-in.
 *
 * A wrong password keeps the address and clears and focuses the password, with the customer's
 * sentence under it; Clerk's lockout says until when.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { CodeStep } from '../../(auth)/CodeStep';
import { clerkErrorMessage, type ShownError } from '../../(auth)/clerk-errors';
import { useFlows, useNavigate } from '../../(auth)/clerk-flows';
import { Problem } from '../../(auth)/fields';
import { useRefocus } from '../../(auth)/flow-ui';
import auth from '../../(auth)/auth.module.css';
import { PasswordField } from '../PasswordField';

type Step = 'credentials' | 'totp' | 'email';

const value = (form: HTMLFormElement, name: string) => {
  const el = form.elements.namedItem(name);
  return el instanceof HTMLInputElement ? el.value : '';
};

export function AdminLoginForm({ locale }: { locale: Locale }) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('credentials');
  const [email, setEmail] = useState('');
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const refocus = useRefocus(form);

  // back on the page in the middle of a sign-in (a reload): straight to its code step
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

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const emailAddress = value(e.currentTarget, 'email').trim();
    const password = value(e.currentTarget, 'password');
    setEmail(emailAddress);
    if (!emailAddress || !password) {
      setError({ message: t(locale, 'auth.invalid'), field: 'password' });
      return refocus('password', true);
    }
    setPending(true);
    const res = await flows.signIn.password({ emailAddress, password });
    setPending(false);
    if (!res.ok) {
      // someone is signed in to Clerk already: their own place
      if (res.error.code === 'session_exists') return navigate('/', { reload: true });
      const shown = clerkErrorMessage(res.error, 'sellerSignIn', locale);
      setError(shown);
      if (shown.field === 'email') refocus('email');
      else if (!shown.locked) refocus('password', true);
      return;
    }
    setError(null);
    if (res.status === 'signed_in') return navigate('/admin', { reload: true });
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
        seller
        submit={flows.signIn.secondFactor}
        onDone={() => navigate('/admin', { reload: true })}
        onResend={flows.signIn.resendEmailCode}
        restart={
          <button type="button" className={auth.inlineLink} onClick={restart}>
            {t(locale, 'auth.code.restart')}
          </button>
        }
      />
    );
  }

  const about = error && !error.locked ? (error.field === 'email' ? 'email' : 'password') : null;
  return (
    <>
      <h1 className={auth.title}>{t(locale, 'admin.area')}</h1>
      <p className={auth.lede}>{t(locale, 'admin.login.lede')}</p>
      <form ref={form} className={auth.form} onSubmit={onSubmit} noValidate>
        <Field
          id="email"
          name="email"
          type="email"
          icon="mail"
          label={t(locale, 'auth.login.email')}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={t(locale, 'admin.login.emailPlaceholder')}
          defaultValue={email}
          aria-invalid={about === 'email' ? true : undefined}
          aria-describedby={about === 'email' ? 'login-problem' : undefined}
          autoFocus={!email}
        />
        <PasswordField locale={locale} problem={about === 'password' ? 'login-problem' : undefined} autoFocus={Boolean(email)} />
        {error ? (
          <Problem alert id="login-problem" icon={error.locked ? 'lock' : 'triangle'}>
            {error.message}
          </Problem>
        ) : null}
        <Button className={auth.submit} variant="primary" type="submit" disabled={pending}>
          {t(locale, 'admin.login.submit')}
        </Button>
      </form>
    </>
  );
}

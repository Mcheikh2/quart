'use client';

import { useActionState, useEffect, useRef, useState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { cx } from '@/components/cx';
import { Problem } from '../../(auth)/fields';
import auth from '../../(auth)/auth.module.css';
import a from '../admin.module.css';
import type { VerifyMode, VerifyState } from '../form-state';
import { cancelChallengeAction } from '../login/actions';
import { verifyAction } from './actions';

/**
 * The 6-digit code, or, through "Utiliser un code de secours", a recovery code in the same place.
 * A wrong code keeps the digits (so a typo shows) and puts the focus back in the field.
 */
export function VerifyForm({ locale, email, expires }: { locale: Locale; email: string; expires: string }) {
  const [state, action, pending] = useActionState<VerifyState, FormData>(verifyAction, {});
  const [mode, setMode] = useState<VerifyMode>('totp');
  const form = useRef<HTMLFormElement>(null);
  // an error belongs to the field it was about
  const shown: VerifyState = state.mode === mode ? state : {};
  const recovery = mode === 'recovery';

  useEffect(() => {
    if (!state.error) return;
    const field = form.current?.elements.namedItem('code');
    if (field instanceof HTMLInputElement) field.focus();
  }, [state]);

  return (
    <>
      <h1 className={auth.title}>{t(locale, recovery ? 'admin.verify.recoveryTitle' : 'admin.verify.title')}</h1>
      <p className={auth.lede}>
        {recovery ? t(locale, 'admin.verify.recoveryLede') : t(locale, 'admin.verify.lede', { email })}
      </p>
      <form ref={form} className={auth.form} action={action} noValidate>
        <input type="hidden" name="method" value={mode} />
        <Field
          // a new field for each mode: focused, empty, with its own keyboard and autofill hints
          key={mode}
          id="code"
          name="code"
          label={t(locale, recovery ? 'admin.verify.recoveryCode' : 'admin.verify.code')}
          className={cx(a.code, recovery && a.recovery)}
          inputMode={recovery ? 'text' : 'numeric'}
          autoComplete={recovery ? 'off' : 'one-time-code'}
          autoCapitalize="none"
          spellCheck={false}
          maxLength={recovery ? 11 : 7}
          placeholder={recovery ? 'xxxx-xxxx' : '000 000'}
          defaultValue={shown.values?.code}
          aria-invalid={shown.error ? true : undefined}
          aria-describedby={shown.error ? 'verify-problem' : undefined}
          disabled={shown.locked}
          autoFocus
        />
        {shown.error && (
          <Problem alert id="verify-problem" icon={shown.locked ? 'lock' : 'triangle'}>
            {shown.error}
          </Problem>
        )}
        <Button className={auth.submit} variant="primary" type="submit" disabled={pending || shown.locked}>
          {t(locale, 'admin.verify.submit')}
        </Button>
      </form>
      <Button
        variant="ghost"
        icon={recovery ? 'phone' : 'key'}
        className={a.swap}
        onClick={() => setMode(recovery ? 'totp' : 'recovery')}
      >
        {t(locale, recovery ? 'admin.verify.useApp' : 'admin.verify.useRecovery')}
      </Button>
      <form className={a.fine} action={cancelChallengeAction}>
        {t(locale, 'admin.verify.expires', { time: expires })}{' '}
        <button type="submit" className={a.inlineLink}>
          {t(locale, 'admin.verify.restart')}
        </button>
      </form>
    </>
  );
}

'use client';

/**
 * The code step of a sign-in (clerk-screens.html "code"; the seller's approved "twofa" sheet): the
 * authenticator's 6 digits, or, through "Utiliser un code de secours", a backup code in the same
 * place; or the code Clerk emailed to check a new device. A wrong code keeps the digits (so a typo
 * shows) and puts the focus back in the field; a lockout locks the field and the button and hides
 * the switch (the backup codes are locked too). The screen says what a code is checked against
 * (`submit`), what follows (`onDone`), and what "Pas vous ?" does (`restart`).
 *
 * Used by the customer's log-in and the seller's log-in and 12-hour check (Plan 3C Tasks 3 and 4).
 */
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { cx } from '@/components/cx';
import { clerkErrorMessage, type FlowScreen, type ShownError } from './clerk-errors';
import type { Outcome, SecondFactor } from './flow-types';
import { Problem, bold } from './fields';
import { RESEND_SECONDS, ResendButton, useCountdown, useRefocus } from './flow-ui';
import s from './auth.module.css';

type Mode = 'totp' | 'backup' | 'email';

export function CodeStep({
  locale,
  email,
  start,
  seller = false,
  contact,
  submit,
  onDone,
  onResend,
  restart,
}: {
  locale: Locale;
  /** The account's address, which the ledes name. */
  email: string;
  /** The authenticator (with the backup-code switch), or the emailed code of a new device. */
  start: 'totp' | 'email';
  /** The seller's sheet: "l'un de vos 10 codes de secours". */
  seller?: boolean;
  /** The seller's address, on the backup sheet, for someone with neither phone nor codes. */
  contact?: string;
  submit: (input: { strategy: SecondFactor; code: string }) => Promise<Outcome<string>>;
  onDone: () => void;
  /** Sends the emailed code again ("Renvoyer le code"). */
  onResend?: () => Promise<Outcome<'code_sent'>>;
  /** After "Pas vous ?": "Recommencer", however the screen starts over. */
  restart: ReactNode;
}) {
  const [mode, setMode] = useState<Mode>(start);
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const refocus = useRefocus(form);
  // the countdown starts with the step: the code has just been sent
  const resend = useCountdown(RESEND_SECONDS);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const field = e.currentTarget.elements.namedItem('code');
    const typed = field instanceof HTMLInputElement ? field.value : '';
    // backup codes in Clerk's format: spaces and dashes don't count
    const code = mode === 'backup' ? typed.replace(/[\s-]/g, '').toLowerCase() : typed.replace(/\s/g, '');
    const strategy: SecondFactor = mode === 'backup' ? 'backup_code' : mode === 'email' ? 'email_code' : 'totp';
    setPending(true);
    const res = await submit({ strategy, code });
    setPending(false);
    if (res.ok) return onDone();
    const screen: FlowScreen = mode === 'backup' ? 'backupCode' : mode === 'email' ? 'emailCode' : 'totp';
    // the digits stay, so a typo shows; the focus goes back to the field (not a locked one)
    const shown = clerkErrorMessage(res.error, screen, locale);
    setError(shown);
    if (!shown.locked) refocus('code');
  }

  const backup = mode === 'backup';
  const byEmail = mode === 'email';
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
            ? t(locale, seller ? 'admin.verify.recoveryLede' : 'auth.code.recoveryLede')
            : t(locale, 'admin.verify.lede', { email })}
      </p>
      <form ref={form} className={s.form} onSubmit={onSubmit} noValidate>
        <Field
          // a new field for each mode: focused, empty, with its own keyboard and autofill hints
          key={mode}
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
              const res = await onResend?.();
              if (!res) return;
              if (!res.ok) return setError(clerkErrorMessage(res.error, 'emailCode', locale));
              setError(null);
              resend.restart();
            }}
          />
        ) : locked ? null : (
          <Button
            variant="ghost"
            icon={backup ? 'phone' : 'key'}
            className={s.swap}
            onClick={() => {
              setError(null);
              setMode(backup ? 'totp' : 'backup');
            }}
          >
            {t(locale, backup ? 'admin.verify.useApp' : 'admin.verify.useRecovery')}
          </Button>
        )}
      </form>
      <div className={s.fineRule}>
        {backup && contact ? (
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
        {t(locale, 'auth.code.notYou')} {restart}
      </div>
    </>
  );
}

'use client';

/**
 * "Vérifiez votre e-mail" (Plan 3C Task 3; clerk-screens.html "verify"): the 6-digit code Clerk
 * sent after the sign-up form. The button says what happens once it is right: "Vérifier et
 * commencer l'essai" (the company is made then, by `completeSignupAction`), or, after an
 * invitation, "Vérifier et rejoindre {company}" (`acceptInviteAction`), whose address is fixed, so
 * "Modifier l'e-mail" isn't offered. A new code can be sent once a minute; it cancels the old one.
 */
import Link from 'next/link';
import { startTransition, useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Field } from '@/components/Field';
import { cx } from '@/components/cx';
import { acceptInviteAction, completeSignupAction } from '../actions';
import { clerkErrorMessage, clockTime, type ShownError } from '../clerk-errors';
import { useFlows, useNavigate } from '../clerk-flows';
import { Problem, bold } from '../fields';
import type { FormState } from '../form-state';
import { RESEND_SECONDS, ResendButton, useCountdown, useRefocus } from '../flow-ui';
import s from '../auth.module.css';

export interface VerifyInvite {
  token: string;
  company: string;
  email: string;
}

type Note = { kind: 'error'; shown: ShownError } | { kind: 'resent'; at: number };

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function VerifyEmailForm({ locale, invite }: { locale: Locale; invite?: VerifyInvite }) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [email, setEmail] = useState(invite?.email ?? '');
  const [meta, setMeta] = useState<Record<string, unknown>>({});
  const [note, setNote] = useState<Note | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const busy = useRef(false);
  const refocus = useRefocus(form);
  const resend = useCountdown(RESEND_SECONDS);
  const codeField = () => {
    const el = form.current?.elements.namedItem('code');
    return el instanceof HTMLInputElement ? el : null;
  };

  // the sign-up in progress; none (a bookmark, a finished one): back to its form
  useEffect(() => {
    let live = true;
    flows.signUp
      .state()
      .then((state) => {
        if (!live) return;
        if (!state) return navigate(invite ? `/invite/${invite.token}` : '/signup');
        if (!invite) setEmail(state.emailAddress);
        setMeta(state.unsafeMetadata);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [flows, navigate, invite]);

  /** Signed in: make what the sign-up was for (the company, or the membership), then on. */
  function finish() {
    const form = new FormData();
    startTransition(async () => {
      let res: FormState;
      if (invite) {
        form.set('name', str(meta.ownerName));
        res = await acceptInviteAction(invite.token, {}, form);
      } else {
        for (const key of ['companyName', 'ownerName', 'timezone', 'locale']) form.set(key, str(meta[key]));
        res = await completeSignupAction({}, form);
      }
      // on success the action has moved the page on; anything else: the account's own page says why
      if (res?.error) navigate('/', { reload: true });
    });
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // one check at a time: a double click must not verify (and create) twice
    if (busy.current) return;
    busy.current = true;
    const code = (codeField()?.value ?? '').replace(/\s/g, '');
    setPending(true);
    const res = await flows.signUp.verifyCode(code);
    if (!res.ok) {
      busy.current = false;
      setPending(false);
      setNote({ kind: 'error', shown: clerkErrorMessage(res.error, 'emailCode', locale) });
      // the digits stay, so a typo shows; the focus goes back to the field
      refocus('code');
      return;
    }
    finish();
  }

  async function onResend() {
    const res = await flows.signUp.resendCode();
    if (!res.ok) return setNote({ kind: 'error', shown: clerkErrorMessage(res.error, 'emailCode', locale) });
    resend.restart();
    setNote({ kind: 'resent', at: Date.now() });
    codeField()?.focus();
  }

  const error = note?.kind === 'error' ? note.shown : null;
  return (
    <>
      <h1 className={s.title}>{t(locale, 'auth.verify.title')}</h1>
      {email ? <p className={cx(s.lede, s.ledeEmail)}>{bold(t(locale, 'auth.verify.lede', { email: '{email}' }), { email })}</p> : null}
      <form ref={form} className={s.form} onSubmit={onSubmit} noValidate>
        <Field
          id="code"
          name="code"
          label={t(locale, 'auth.verify.code')}
          className={s.code}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={7}
          placeholder="000 000"
          aria-invalid={error ? true : undefined}
          aria-describedby={note ? 'code-note' : undefined}
          autoFocus
        />
        {note?.kind === 'error' ? (
          <Problem alert id="code-note" icon={note.shown.locked ? 'lock' : 'triangle'}>
            {note.shown.message}
          </Problem>
        ) : note?.kind === 'resent' ? (
          <Problem alert id="code-note" icon="mail" tone="neutral">
            {t(locale, 'auth.verify.resent', { time: clockTime(note.at) })}
          </Problem>
        ) : null}
        <Button className={s.submit} variant="primary" type="submit" disabled={pending}>
          {invite ? t(locale, 'auth.verify.submitInvite', { company: invite.company }) : t(locale, 'auth.verify.submit')}
        </Button>
        <ResendButton locale={locale} left={resend.left} onResend={onResend} />
      </form>
      <p className={s.fineRule}>
        {t(locale, 'auth.verify.spam')}
        {invite ? null : (
          <>
            <br />
            {t(locale, 'auth.verify.wrongAddress')} <Link href="/signup?edit=1">{t(locale, 'auth.verify.changeEmail')}</Link>
          </>
        )}
      </p>
    </>
  );
}

'use client';

/**
 * The authenticator's setup on Clerk (Plan 3C Task 4; admin-screens.html "twofa", clerk-screens.html
 * "confirm"), for a seller signed in with the password only:
 *
 * - "Confirmez votre mot de passe", only when the password was typed 10 minutes ago or more (Clerk
 *   makes the key only after a fresh password: its reverification). A check, not a step: no bar.
 * - Step 1 of 2: the key from Clerk (`createTOTP`), as a QR code drawn from its `otpauth://` URI and
 *   as text in groups of four, then the first code ("Activer", `verifyTOTP`).
 * - Step 2 of 2: the ten backup codes Clerk made, shown this once (or, if Clerk couldn't make them,
 *   a way to make them again).
 *
 * Once the authenticator is on, the server is told to forget Clerk's cached answer
 * (`totpEnabledAction`, best effort), so "J'ai noté mes codes" opens the seller area at once.
 */
import Image from 'next/image';
import Link from 'next/link';
import QRCode from 'qrcode';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { tokens } from '@quart/ui-tokens';
import { Button, buttonClass } from '@/components/Button';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { clerkErrorMessage, type ShownError } from '../../(auth)/clerk-errors';
import { useFlows } from '../../(auth)/clerk-flows';
import { Problem } from '../../(auth)/fields';
import { LogoutButton, useRefocus } from '../../(auth)/flow-ui';
import auth from '../../(auth)/auth.module.css';
import a from '../admin.module.css';
import { cancelChallengeAction } from '../login/actions';
import { PasswordField } from '../PasswordField';
import { Steps } from '../Steps';
import { totpEnabledAction } from './actions';

/** Clerk's answer when it wants the password again first. */
const REVERIFY = 'session_reverification_required';

const QR_OPTIONS = {
  errorCorrectionLevel: 'M',
  margin: 0,
  width: 320,
  color: { dark: tokens.color.ink, light: tokens.color.paper },
} as const;

type Phase = 'loading' | 'confirm' | 'key' | 'codes' | 'failed';

const typed = (form: HTMLFormElement, name: string) => {
  const el = form.elements.namedItem(name);
  return el instanceof HTMLInputElement ? el.value : '';
};

export function SetupFlow({ locale, email }: { locale: Locale; email: string }) {
  const flows = useFlows();
  const [phase, setPhase] = useState<Phase>('loading');
  const [key, setKey] = useState<{ secret: string; qr: string } | null>(null);
  const [codes, setCodes] = useState<string[]>([]);

  const makeKey = useCallback(async () => {
    const res = await flows.seller.createTotp();
    if (!res.ok) return setPhase(res.error.code === REVERIFY ? 'confirm' : 'failed');
    setKey({ secret: res.secret, qr: await QRCode.toDataURL(res.uri, QR_OPTIONS) });
    setPhase('key');
  }, [flows]);

  // on arrival: the password check if Clerk would want it, else the key straight away
  useEffect(() => {
    let live = true;
    flows.seller
      .passwordIsStale()
      .then((stale) => {
        if (!live) return;
        if (stale) setPhase('confirm');
        else void makeKey();
      })
      .catch(() => live && setPhase('failed'));
    return () => {
      live = false;
    };
  }, [flows, makeKey]);

  switch (phase) {
    case 'loading':
      return null;
    case 'confirm':
      // after the check: the key already shown, if any (a new one would undo the scan), else a new one
      return <ConfirmSheet locale={locale} email={email} onConfirmed={() => (key ? setPhase('key') : void makeKey())} />;
    case 'key':
      return (
        <KeySheet
          locale={locale}
          setup={key!}
          onReverify={() => setPhase('confirm')}
          onEnabled={(backupCodes) => {
            setCodes(backupCodes);
            setPhase('codes');
          }}
        />
      );
    case 'codes':
      return <CodesSheet locale={locale} codes={codes} email={email} />;
    case 'failed':
      return (
        <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
          <h1 className={auth.title}>{t(locale, 'admin.setup.title')}</h1>
          <div className={auth.notice}>
            <Problem alert>{t(locale, 'auth.generic')}</Problem>
          </div>
          <div className={auth.fineRule}>
            <CancelLink locale={locale} />
          </div>
        </Sheet>
      );
  }
}

/** "Annuler et se déconnecter": out of Clerk, back to the seller's log-in. */
function CancelLink({ locale }: { locale: Locale }) {
  return (
    <LogoutButton to="/admin/login" action={cancelChallengeAction} className={auth.inlineLink} formClassName={auth.inlineForm}>
      {t(locale, 'admin.setup.cancel')}
    </LogoutButton>
  );
}

/** "Confirmez votre mot de passe" (clerk-screens.html "confirm"): the address read-only, the password. */
function ConfirmSheet({ locale, email, onConfirmed }: { locale: Locale; email: string; onConfirmed: () => void }) {
  const flows = useFlows();
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const refocus = useRefocus(form);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    const res = await flows.seller.confirmPassword(typed(e.currentTarget, 'password'));
    setPending(false);
    if (res.ok) return onConfirmed();
    const shown = clerkErrorMessage(res.error, 'confirmPassword', locale);
    setError(shown);
    // wrong: cleared and focused, as on the sign-in; locked: the field and the button lock
    if (!shown.locked) refocus('password', true);
  }

  const locked = Boolean(error?.locked);
  return (
    <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
      <h1 className={auth.title}>{t(locale, 'admin.confirm.title')}</h1>
      <p className={auth.lede}>{t(locale, 'admin.confirm.lede')}</p>
      <form ref={form} className={auth.form} onSubmit={onSubmit} noValidate>
        <Field
          id="confirm-email"
          name="email"
          type="email"
          icon="mail"
          label={t(locale, 'auth.login.email')}
          className={auth.readOnly}
          autoComplete="username"
          value={email}
          readOnly
        />
        <PasswordField locale={locale} problem={error && !locked ? 'confirm-problem' : undefined} readOnly={locked} autoFocus />
        {error ? (
          <Problem alert id="confirm-problem" icon={locked ? 'lock' : 'triangle'}>
            {error.message}
          </Problem>
        ) : null}
        <Button className={auth.submit} variant="primary" type="submit" disabled={pending || locked}>
          {t(locale, 'admin.confirm.submit')}
        </Button>
      </form>
      <div className={auth.fineRule}>
        {t(locale, 'admin.confirm.notYours')} <CancelLink locale={locale} />
      </div>
    </Sheet>
  );
}

/** Step 1 of 2: the QR code and the key, then the first code. */
function KeySheet({
  locale,
  setup,
  onEnabled,
  onReverify,
}: {
  locale: Locale;
  setup: { secret: string; qr: string };
  onEnabled: (backupCodes: string[]) => void;
  onReverify: () => void;
}) {
  const flows = useFlows();
  const [error, setError] = useState<ShownError | null>(null);
  const [pending, setPending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const refocus = useRefocus(form);
  const groups = setup.secret.match(/.{1,4}/g) ?? [];

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    const res = await flows.seller.enableTotp(typed(e.currentTarget, 'code').replace(/\s/g, ''));
    setPending(false);
    // A hint, best effort and never awaited: the server stops trusting its minute-old "no
    // authenticator" (the setup page asks Clerk afresh anyway). Its failure must never stand
    // between the seller and the codes, which Clerk hands over only once.
    totpEnabledAction().catch(() => {});
    if (res.ok) return onEnabled(res.backupCodes);
    if (res.error.code === REVERIFY) return onReverify();
    // the digits stay, so a typo shows; the focus goes back to the field
    const shown = clerkErrorMessage(res.error, 'setupCode', locale);
    setError(shown);
    if (!shown.locked) refocus('code');
  }

  const locked = Boolean(error?.locked);
  return (
    <Sheet as="div" className={cx(auth.sheet, a.wide)}>
      <Steps step={1} text={t(locale, 'admin.step', { n: 1 })} />
      <h1 className={auth.title}>{t(locale, 'admin.setup.title')}</h1>
      <p className={auth.lede}>{t(locale, 'admin.setup.lede')}</p>

      <div className={a.qrRow}>
        <span className={a.qr}>
          <Image src={setup.qr} alt={t(locale, 'admin.setup.qr')} width={160} height={160} unoptimized />
        </span>
        <div>
          <p className={a.stepHead}>
            <span className={a.stepNo} aria-hidden="true">
              1
            </span>
            <span>
              {t(locale, 'admin.setup.scan')}
              <span className={a.stepNote}>{t(locale, 'admin.setup.apps')}</span>
            </span>
          </p>
          <div className={a.indent}>
            <p className={a.keyLabel}>{t(locale, 'admin.setup.noCamera')}</p>
            {/* read right after its sentence; a paragraph can't carry a name of its own */}
            <p className={a.secret} id="setup-key">
              {groups.map((g, i) => (
                <span key={i}>{g}</span>
              ))}
            </p>
            <CopyButton
              text={setup.secret}
              label={t(locale, 'admin.setup.copyKey')}
              copied={t(locale, 'admin.codes.copied')}
              className={a.copy}
              size="sm"
            />
          </div>
        </div>
      </div>

      <form ref={form} className={a.confirm} onSubmit={onSubmit} noValidate>
        <p className={a.stepHead} aria-hidden="true">
          <span className={a.stepNo}>2</span>
          <span>{t(locale, 'admin.setup.enter')}</span>
        </p>
        <div className={cx(a.indent, a.codeLine)}>
          <Field
            id="setup-code"
            name="code"
            label={t(locale, 'admin.setup.enter')}
            labelHidden
            className={cx(a.code, locked && auth.readOnly)}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            placeholder="000 000"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'setup-problem' : undefined}
            readOnly={locked}
            autoFocus
          />
          <Button variant="primary" type="submit" disabled={pending || locked}>
            {t(locale, 'admin.setup.submit')}
          </Button>
        </div>
        {error ? (
          <div className={a.indent}>
            <Problem alert id="setup-problem" icon={locked ? 'lock' : 'triangle'}>
              {error.message}
            </Problem>
          </div>
        ) : null}
      </form>

      <div className={auth.fineRule}>
        {t(locale, 'admin.setup.codeChanges')} <CancelLink locale={locale} />
      </div>
    </Sheet>
  );
}

/**
 * Step 2 of 2: the ten codes in a ruled 2 × 5 grid, to download or copy, shown this once. When
 * Clerk turned the authenticator on but couldn't make the codes, the sheet says so and offers to
 * make them again (only the codes: the authenticator stays as it is), or to go on without them.
 */
function CodesSheet({ locale, codes: given, email }: { locale: Locale; codes: string[]; email: string }) {
  const flows = useFlows();
  const [codes, setCodes] = useState(given);
  const [pending, setPending] = useState(false);
  // the day they were made, for the file's name and first lines
  const [day] = useState(() => new Date().toISOString().slice(0, 10));

  async function retry() {
    setPending(true);
    const res = await flows.seller.createBackupCodes();
    setPending(false);
    if (res.ok) setCodes(res.backupCodes);
  }

  if (codes.length === 0) {
    return (
      <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
        <Steps step={2} text={t(locale, 'admin.step', { n: 2 })} />
        <h1 className={auth.title}>{t(locale, 'admin.codes.title')}</h1>
        <div className={auth.notice}>
          <Problem alert>{t(locale, 'admin.codes.missing')}</Problem>
        </div>
        <div className={a.codeActions}>
          <Button variant="primary" onClick={retry} disabled={pending}>
            {t(locale, 'admin.codes.retry')}
          </Button>
        </div>
        <Link className={cx(buttonClass('secondary'), a.done)} href="/admin">
          {t(locale, 'admin.codes.later')}
        </Link>
      </Sheet>
    );
  }

  function download() {
    const body = [`${t(locale, 'admin.codes.list')} · Quart vendeur`, email, day, '', ...codes, ''].join('\r\n');
    const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `quart-vendeur-${day}.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    // not at once: the browser may not have started reading the file yet, and would cancel it
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  return (
    <Sheet as="div" className={cx(auth.sheet, a.narrow)}>
      <Steps step={2} text={t(locale, 'admin.step', { n: 2 })} />
      <h1 className={auth.title}>{t(locale, 'admin.codes.title')}</h1>
      <p className={auth.lede}>{t(locale, 'admin.codes.lede')}</p>
      <ul className={a.codes} aria-label={t(locale, 'admin.codes.list')}>
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className={a.codeActions}>
        <Button icon="download" onClick={download}>
          {t(locale, 'admin.codes.download')}
        </Button>
        <CopyButton text={codes.join('\n')} label={t(locale, 'admin.codes.copy')} copied={t(locale, 'admin.codes.copied')} />
      </div>
      <p className={a.note}>
        <Icon name="lock" />
        <span>{t(locale, 'admin.codes.keep')}</span>
      </p>
      <Link className={cx(buttonClass('primary'), a.done)} href="/admin">
        {t(locale, 'admin.codes.done')}
      </Link>
    </Sheet>
  );
}

/** A ghost button that copies `text`, says "Copié" for two seconds, and tells screen readers. */
function CopyButton({
  text,
  label,
  copied,
  className,
  size,
}: {
  text: string;
  label: string;
  copied: string;
  className?: string;
  size?: 'sm';
}) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const id = setTimeout(() => setDone(false), 2000);
    return () => clearTimeout(id);
  }, [done]);
  return (
    <>
      <Button
        variant="ghost"
        size={size}
        icon={done ? 'check' : 'copy'}
        className={className}
        onClick={() => {
          navigator.clipboard?.writeText(text).then(
            () => setDone(true),
            () => {},
          );
        }}
      >
        {done ? copied : label}
      </Button>
      <span role="status" className={a.visuallyHidden}>
        {done ? copied : ''}
      </span>
    </>
  );
}

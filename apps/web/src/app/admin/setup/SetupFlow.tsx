'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useRef, useState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button, buttonClass } from '@/components/Button';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import { Sheet } from '@/components/Sheet';
import { cx } from '@/components/cx';
import { Problem } from '../../(auth)/fields';
import auth from '../../(auth)/auth.module.css';
import a from '../admin.module.css';
import type { SetupState } from '../form-state';
import { cancelChallengeAction } from '../login/actions';
import { Steps } from '../Steps';
import { confirmSetupAction } from './actions';

export interface SetupProps {
  locale: Locale;
  /** What to scan or type; null once the seller is signed in (the codes are then on screen). */
  setup: { qr: string; secret: string } | null;
}

/**
 * Step 1 of 2, the authenticator (QR code, key, a code to confirm), then step 2 of 2, the ten
 * recovery codes, shown once. Confirming signs the seller in, which re-renders the page with
 * `setup` null: this component keeps its place in the tree, so the codes stay until "J'ai noté mes
 * codes". Opened by a signed-in seller later, with no codes to show, it moves on to /admin.
 */
export function SetupFlow({ locale, setup }: SetupProps) {
  const [state, action, pending] = useActionState<SetupState, FormData>(confirmSetupAction, {});
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const nothingToShow = setup === null && !state.codes;
  useEffect(() => {
    if (nothingToShow) router.replace('/admin');
  }, [nothingToShow, router]);
  // a wrong code: back to the field (the button, disabled while checking, dropped the focus)
  useEffect(() => {
    if (!state.error) return;
    const field = form.current?.elements.namedItem('code');
    if (field instanceof HTMLInputElement) field.focus();
  }, [state]);

  if (state.codes) {
    return <CodesSheet locale={locale} codes={state.codes} email={state.email ?? ''} issuedAt={state.issuedAt ?? ''} />;
  }
  if (!setup) return null;
  const groups = setup.secret.match(/.{1,4}/g) ?? [];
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

      <form ref={form} className={a.confirm} action={action} noValidate>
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
            className={a.code}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            placeholder="000 000"
            defaultValue={state.values?.code}
            aria-invalid={state.error ? true : undefined}
            aria-describedby={state.error ? 'setup-problem' : undefined}
            autoFocus
          />
          <Button variant="primary" type="submit" disabled={pending}>
            {t(locale, 'admin.setup.submit')}
          </Button>
        </div>
        {state.error && (
          <div className={a.indent}>
            <Problem alert id="setup-problem">
              {state.error}
            </Problem>
          </div>
        )}
      </form>

      <form className={a.fine} action={cancelChallengeAction}>
        {t(locale, 'admin.setup.codeChanges')}{' '}
        <button type="submit" className={a.inlineLink}>
          {t(locale, 'admin.setup.cancel')}
        </button>
      </form>
    </Sheet>
  );
}

/** Step 2 of 2: the ten codes in a ruled 2 × 5 grid, to download or copy, shown this once. */
function CodesSheet({ locale, codes, email, issuedAt }: { locale: Locale; codes: string[]; email: string; issuedAt: string }) {
  const day = issuedAt.slice(0, 10);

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

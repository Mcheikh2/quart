'use client';

/**
 * Small pieces the Clerk-backed screens share (Plan 3C Task 3): the resend button with its
 * countdown, the bot-check slot, sign-out through Clerk, and the "Vérifié" tag.
 */
import { useEffect, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { cx } from '@/components/cx';
import { logoutAction } from './actions';
import { useFlows, useNavigate } from './clerk-flows';
import s from './auth.module.css';

/** Seconds between two sends of a code (Clerk's own limit is about the same). */
export const RESEND_SECONDS = 60;

/**
 * After an error, the focus goes back to a field of `form` (emptied first, for a refused
 * password), once React has drawn the message and enabled the form again. Returns the request.
 */
export function useRefocus(form: RefObject<HTMLFormElement | null>): (name: string, clear?: boolean) => void {
  const [request, setRequest] = useState<{ name: string; clear: boolean; n: number } | null>(null);
  useEffect(() => {
    if (!request) return;
    const el = form.current?.elements.namedItem(request.name);
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
    if (request.clear && el instanceof HTMLInputElement) el.value = '';
    el.focus();
  }, [request, form]);
  return (name, clear = false) => setRequest((prev) => ({ name, clear, n: (prev?.n ?? 0) + 1 }));
}

/** "0:42". */
export const minSec = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** A countdown in whole seconds; `restart()` starts it again from `from`. */
export function useCountdown(from: number): { left: number; restart: () => void } {
  const [until, setUntil] = useState(() => Date.now() + from * 1000);
  const [now, setNow] = useState(() => Date.now());
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => {
    if (left <= 0) return;
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [left]);
  return {
    left,
    restart: () => {
      const at = Date.now();
      setNow(at);
      setUntil(at + from * 1000);
    },
  };
}

/**
 * "Renvoyer le code": a ghost button with the mail icon, locked with a countdown for a minute after
 * each send (`aria-disabled`, so it keeps its place in the tab order and says why).
 */
export function ResendButton({
  locale,
  left,
  pending,
  onResend,
}: {
  locale: Locale;
  left: number;
  pending?: boolean;
  onResend: () => void;
}) {
  const waiting = left > 0;
  return (
    <Button
      variant="ghost"
      icon="mail"
      className={s.swap}
      aria-disabled={waiting || pending ? true : undefined}
      onClick={() => {
        if (!waiting && !pending) onResend();
      }}
    >
      {waiting ? (
        <span>
          {t(locale, 'auth.verify.resendIn', { time: '{time}' })
            .split(/(\{time\})/)
            .map((piece, i) =>
              piece === '{time}' ? (
                <span key={i} className="n">
                  {minSec(left)}
                </span>
              ) : (
                piece
              ),
            )}
        </span>
      ) : (
        t(locale, 'auth.verify.resend')
      )}
    </Button>
  );
}

/**
 * Clerk's bot check renders into this element on a sign-up (Cloudflare Turnstile, usually
 * invisible). It must be in the page when the sign-up starts; empty, it adds no gap.
 */
export function ClerkCaptcha() {
  return <div id="clerk-captcha" className={s.captcha} />;
}

/** "Vérifié", at the end of a read-only field. */
export function Verified({ locale }: { locale: Locale }) {
  return (
    <span className={s.verified}>
      <Icon name="check" />
      {t(locale, 'auth.verify.verified')}
    </span>
  );
}

/** Under the sheet, for a signed-in account: "Pas votre compte ? Se déconnecter". */
export function SignOutLine({ question, label }: { question: string; label: string }) {
  return (
    <div className={s.alt}>
      {question}{' '}
      <LogoutButton className={cx(s.link, s.altButton)} formClassName={s.inlineForm}>
        {label}
      </LogoutButton>
    </div>
  );
}

/**
 * Signs out of Clerk, in the browser (Clerk's `signOut()`, which ends the session and its cookie at
 * once), then to the log-in. Without JS the form posts `logoutAction`, which ends the session on
 * Clerk's side.
 */
export function LogoutButton({
  children,
  className,
  formClassName,
}: {
  children: ReactNode;
  className?: string;
  formClassName?: string;
}) {
  const flows = useFlows();
  const navigate = useNavigate();
  const [pending, setPending] = useState(false);
  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setPending(true);
    try {
      await flows.signOut();
    } finally {
      navigate('/login', { reload: true });
    }
  };
  return (
    <form action={logoutAction} onSubmit={onSubmit} className={formClassName}>
      <button type="submit" className={cx(className)} disabled={pending}>
        {children}
      </button>
    </form>
  );
}

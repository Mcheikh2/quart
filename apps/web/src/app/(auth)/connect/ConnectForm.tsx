'use client';

/**
 * Connect and Cancel. Connect asks the server for a single-use code, and only this script then
 * takes the browser to the app on this computer (127.0.0.1): the server never redirects there.
 */
import { unstable_rethrow } from 'next/navigation';
import { useRef, useState, useTransition, type FormEvent } from 'react';
import { t, type Locale } from '@quart/shared';
import { Button } from '@/components/Button';
import { connectDeviceAction } from '../actions';
import { Problem } from '../fields';
import { callbackUrl, leaveTo } from './callback';
import type { ConnectRequest } from './request';
import s from '../auth.module.css';

export function ConnectForm({
  locale,
  request,
  account,
}: {
  locale: Locale;
  request: ConnectRequest;
  /** The Quart user the page shows: the action connects no other. */
  account: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [pending, startTransition] = useTransition();
  // a second click before the buttons are drawn disabled must not make a second code
  const busy = useRef(false);

  function leave(answer: Parameters<typeof callbackUrl>[1]) {
    busy.current = true;
    setLeaving(true);
    leaveTo(callbackUrl(request, answer));
  }

  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy.current) return;
    busy.current = true;
    setError(null);
    startTransition(async () => {
      try {
        const res = await connectDeviceAction(request, account);
        if (res.code !== undefined) return leave({ code: res.code });
        setError(res.error);
      } catch (err) {
        unstable_rethrow(err); // sent on by the server: signed out meanwhile, or another account
        setError(t(locale, 'auth.generic'));
      }
      busy.current = false;
    });
  }

  const disabled = pending || leaving;
  return (
    <form className={s.form} onSubmit={onSubmit}>
      {error ? <Problem alert>{error}</Problem> : null}
      <Button className={s.submit} variant="primary" type="submit" disabled={disabled}>
        {t(locale, 'auth.connect.submit')}
      </Button>
      <Button
        className={s.swap}
        variant="ghost"
        disabled={disabled}
        onClick={() => {
          if (!busy.current) leave({ error: 'cancelled' });
        }}
      >
        {t(locale, 'common.cancel')}
      </Button>
    </form>
  );
}

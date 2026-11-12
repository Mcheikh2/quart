'use client';

import { useState } from 'react';
import { t, type Locale } from '@quart/shared';
import { Field } from '@/components/Field';
import { Icon } from '@/components/Icon';
import auth from '../(auth)/auth.module.css';
import a from './admin.module.css';

/**
 * The seller sheets' password (admin-screens.html "signin", clerk-screens.html "confirm"): the key
 * icon and "Afficher le mot de passe" at the end of the box, as a toggle. Locked (read-only, on
 * frost), it has no toggle.
 */
export function PasswordField({
  locale,
  problem,
  readOnly = false,
  autoFocus,
}: {
  locale: Locale;
  /** The id of the problem shown about this field, if any: the field is then marked invalid. */
  problem?: string;
  readOnly?: boolean;
  autoFocus?: boolean;
}) {
  const [shown, setShown] = useState(false);
  return (
    <Field
      id="password"
      name="password"
      type={shown ? 'text' : 'password'}
      icon="key"
      label={t(locale, 'auth.login.password')}
      autoComplete="current-password"
      autoFocus={autoFocus}
      readOnly={readOnly}
      className={readOnly ? auth.readOnly : undefined}
      aria-invalid={problem ? true : undefined}
      aria-describedby={problem}
      end={
        readOnly ? undefined : (
          <button
            type="button"
            className={a.reveal}
            aria-label={t(locale, 'admin.login.showPassword')}
            aria-pressed={shown}
            onClick={() => setShown((v) => !v)}
          >
            <Icon name={shown ? 'eye-off' : 'eye'} />
          </button>
        )
      }
    />
  );
}

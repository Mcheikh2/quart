/**
 * Clerk's error codes as Quart's own sentences, in French and English (Plan 3C Task 3).
 * Each screen says where a message goes: under a field, or above the button for
 * the whole form. The same code can read differently by screen: an unknown address is "wrong email
 * or password" at the log-in, but named plainly on "Mot de passe oublié". No I/O: the browser runs it.
 */
import { t, type Locale, type MessageKey } from '@quart/shared';
import type { FlowError } from './flow-types';

/** The screen a Clerk call was made from. */
export type FlowScreen =
  | 'signUp'
  | 'signIn'
  | 'totp'
  | 'backupCode'
  | 'emailCode'
  | 'forgot'
  | 'resetCode'
  | 'resetPassword'
  /* the seller's (Plan 3C Task 4) */
  | 'sellerSignIn'
  | 'confirmPassword'
  | 'setupCode';

/** Each screen's lockout sentence, with the time (the approved seller ones say it their way). */
const LOCKED: Partial<Record<FlowScreen, MessageKey>> = {
  sellerSignIn: 'admin.login.locked',
  confirmPassword: 'admin.confirm.locked',
};

export interface ShownError {
  message: string;
  /** Under this field; none: above the button, for the whole form. */
  field?: 'email' | 'password' | 'code';
  /** A lockout: the field and the button lock, and the message carries the lock. */
  locked?: boolean;
}

const PASSWORD_RULES = new Set([
  'form_password_length_too_short',
  'form_password_length_too_long',
  'form_password_not_strong_enough',
  'form_password_size_in_bytes_exceeded',
  'form_password_validation_failed',
]);

const EMAIL_FORMAT = new Set(['form_param_format_invalid', 'form_param_nil', 'form_param_missing', 'form_param_value_invalid']);

/** "15:32", in the browser's own time. */
export function clockTime(at: number | Date): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

export function clerkErrorMessage(err: FlowError, screen: FlowScreen, locale: Locale): ShownError {
  const say = (key: MessageKey, field?: ShownError['field'], vars?: Record<string, string>): ShownError =>
    field ? { message: t(locale, key, vars), field } : { message: t(locale, key, vars) };
  const code = err.code;

  if (code === 'user_locked') {
    const message = err.lockedUntil
      ? t(locale, LOCKED[screen] ?? 'auth.code.locked', { time: clockTime(err.lockedUntil) })
      : t(locale, 'auth.code.lockedLater');
    return { message, locked: true };
  }
  if (code === 'user_deactivated' || code === 'user_banned') return say('auth.deactivated');
  if (code === 'captcha_invalid') return say('auth.captcha.failed');
  if (code.startsWith('captcha_')) return say('auth.captcha.blocked');

  switch (screen) {
    case 'signIn':
    case 'sellerSignIn':
      if (code === 'form_password_incorrect' || code === 'form_identifier_not_found' || code === 'strategy_for_user_invalid') {
        return say('auth.invalid', 'password');
      }
      if (code === 'form_password_pwned') return say('auth.login.pwned', 'password');
      if (EMAIL_FORMAT.has(code)) return say('auth.error.email', 'email');
      break;
    case 'signUp':
      if (code === 'form_identifier_exists') return say('auth.error.emailTaken', 'email');
      if (code === 'form_password_pwned') return say('auth.reset.pwned', 'password');
      if (PASSWORD_RULES.has(code)) return say('auth.error.password', 'password');
      if (EMAIL_FORMAT.has(code)) return say('auth.error.email', 'email');
      break;
    case 'forgot':
      if (code === 'form_identifier_not_found') return say('auth.forgot.unknown', 'email');
      if (EMAIL_FORMAT.has(code)) return say('auth.error.email', 'email');
      break;
    case 'resetPassword':
      if (code === 'form_password_pwned') return say('auth.reset.pwned', 'password');
      if (PASSWORD_RULES.has(code)) return say('auth.error.password', 'password');
      break;
    case 'emailCode':
    case 'resetCode':
      if (code === 'form_code_incorrect') return say('auth.verify.wrong', 'code');
      if (code === 'verification_expired') return say('auth.verify.expired', 'code');
      if (code === 'verification_failed' || code === 'too_many_requests') return say('auth.verify.tooMany', 'code');
      break;
    case 'totp':
    case 'setupCode':
      if (code === 'form_code_incorrect' || code === 'verification_failed') return say('admin.verify.wrong', 'code');
      break;
    case 'confirmPassword':
      if (code === 'form_password_incorrect') return say('admin.confirm.wrong', 'password');
      break;
    case 'backupCode':
      // one sentence for wrong and used: telling them apart would help a guesser
      if (code === 'form_code_incorrect' || code === 'verification_failed') return say('admin.verify.wrongRecovery', 'code');
      break;
  }
  return say('auth.generic');
}

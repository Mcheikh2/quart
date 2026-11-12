/** What the seller's sign-in forms get back from their actions. Errors are already translated. */

export interface AdminLoginState {
  error?: string;
  /** The address is locked: the error says until when. */
  locked?: boolean;
  values?: { email: string };
}

export interface SetupState {
  error?: string;
  values?: { code: string };
  /** Set once the authenticator is on: the ten recovery codes, shown this once. */
  codes?: string[];
  email?: string;
  /** When the codes were made (ISO), for the downloaded file. */
  issuedAt?: string;
}

export type VerifyMode = 'totp' | 'recovery';

export interface VerifyState {
  error?: string;
  locked?: boolean;
  /** Which field the error is about, so switching fields doesn't carry it over. */
  mode?: VerifyMode;
  values?: { code: string };
}

/** A text field of a posted form ('' when absent). */
export function formText(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v : '';
}

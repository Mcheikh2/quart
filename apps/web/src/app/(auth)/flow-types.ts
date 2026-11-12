/**
 * What the sign-in screens ask of Clerk, and what they get back (Plan 3C Task 3). One contract for
 * both sides of `clerk-flows.ts`: the real Clerk's Core 3 futures in the browser (live mode), and
 * fake mode's dev route (`POST /api/dev/fake-clerk`). No I/O and no directive: the browser and the
 * dev route both import it.
 */

/** A Clerk error as the screens need it: Clerk's code, and the end of a lockout when it is known. */
export interface FlowError {
  /** Clerk's error code (`form_password_incorrect`, `form_code_incorrect`, `user_locked`, …). */
  code: string;
  /** For `user_locked`: when the lockout ends (epoch ms), if Clerk said. */
  lockedUntil?: number;
}

/** A step's result: where the flow stands now (with what the step brought back), or what went wrong. */
export type Outcome<S extends string, D extends object = object> = ({ ok: true; status: S } & D) | { ok: false; error: FlowError };

/** `signed_in`: the session is active (Clerk's `finalize()` ran): Quart's server takes over. */
export type SignedIn = 'signed_in';

/** A sign-up waiting for its email code (`/verify-email`), or null when there is none. */
export interface SignUpState {
  emailAddress: string;
  /** The fields Quart's form left in the sign-up's `unsafeMetadata` (company, name, zone, language). */
  unsafeMetadata: Record<string, unknown>;
}

/** Where a sign-in attempt stands (the code step, a reset), or null when there is none. */
export interface SignInState {
  /** Clerk's `signIn.status`. */
  status: string;
  /** The email the attempt is for. */
  identifier: string | null;
  /** The first factor being verified (`reset_password_email_code` during a reset), if any. */
  firstFactor: string | null;
}

export type SecondFactor = 'totp' | 'backup_code' | 'email_code';

export interface ClerkFlows {
  mode: 'live' | 'fake';
  signUp: {
    state(): Promise<SignUpState | null>;
    /** Creates the sign-up (email, password, Quart's fields in `unsafeMetadata`) and sends the code. */
    start(input: { emailAddress: string; password: string; unsafeMetadata: Record<string, string> }): Promise<Outcome<'code_sent'>>;
    resendCode(): Promise<Outcome<'code_sent'>>;
    /** Checks the code; once Clerk says complete, makes the session active. */
    verifyCode(code: string): Promise<Outcome<SignedIn>>;
  };
  signIn: {
    state(): Promise<SignInState | null>;
    /**
     * Email and password. `needs_second_factor`: the person's authenticator (or a backup code) comes
     * next. `needs_client_trust`: Clerk wants an email code on this new device (it has been sent).
     */
    password(input: { emailAddress: string; password: string }): Promise<Outcome<SignedIn | 'needs_second_factor' | 'needs_client_trust'>>;
    secondFactor(input: { strategy: SecondFactor; code: string }): Promise<Outcome<SignedIn>>;
    /** Sends the email code again (client trust). */
    resendEmailCode(): Promise<Outcome<'code_sent'>>;
    /** "Pas vous ? Recommencer": drops the attempt. */
    restart(): Promise<void>;
  };
  reset: {
    /** "Mot de passe oublié": starts a sign-in for the address and sends the reset code. */
    start(emailAddress: string): Promise<Outcome<'code_sent'>>;
    resendCode(): Promise<Outcome<'code_sent'>>;
    verifyCode(code: string): Promise<Outcome<'needs_new_password'>>;
    /** Saves the new password and ends the account's OTHER web sessions; then signed in, or the code step. */
    newPassword(password: string): Promise<Outcome<SignedIn | 'needs_second_factor'>>;
  };
  /**
   * The seller, signed in (Plan 3C Task 4): the authenticator's setup on the Clerk user, and the
   * 12-hour code through Clerk's session reverification.
   */
  seller: {
    /**
     * Whether Clerk wants the password again before it makes an authenticator key: it was typed
     * 10 minutes ago or more (or never, in this session).
     */
    passwordIsStale(): Promise<boolean>;
    /** "Confirmez votre mot de passe": Clerk's reverification with the password (first factor). */
    confirmPassword(password: string): Promise<Outcome<'confirmed'>>;
    /** A new authenticator key: the secret to type, and the `otpauth://` URI the QR code draws. */
    createTotp(): Promise<Outcome<'created', { secret: string; uri: string }>>;
    /**
     * "Activer": the first code turns the authenticator on, and brings the ten backup codes. The
     * same code also counts as the session's second factor when Clerk takes it twice. Once the
     * code is accepted it never fails: when Clerk couldn't make the codes, `backupCodes` is empty
     * (the authenticator is on all the same; `createBackupCodes` tries again).
     */
    enableTotp(code: string): Promise<Outcome<'enabled', { backupCodes: string[] }>>;
    /** Ten new backup codes for an account with the authenticator (the old ones stop working). */
    createBackupCodes(): Promise<Outcome<'created', { backupCodes: string[] }>>;
    /** The 12-hour code: Clerk's second-factor reverification of this session. */
    verify(input: { strategy: 'totp' | 'backup_code'; code: string }): Promise<Outcome<'verified'>>;
  };
  /** Ends this browser's Clerk session. It throws when Clerk can't be reached. */
  signOut(): Promise<void>;
}

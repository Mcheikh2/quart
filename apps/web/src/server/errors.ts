export type AppErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'company_read_only'
  | 'company_suspended'
  | 'validation'
  | 'overlap'
  | 'entry_closed'
  | 'already_member'
  | 'invite_expired'
  | 'invite_used'
  /** The Clerk account's primary address isn't verified (Plan 3C: only a verified address counts). */
  | 'email_unverified'
  /** The invite is for another address than the Clerk account's verified one. */
  | 'invite_wrong_email'
  | 'email_taken'
  | 'last_owner'
  | 'role_not_manager'
  | 'screenshots_disabled'
  | 'screenshot_limit'
  | 'screenshot_registered'
  | 'screenshot_block_open'
  | 'screenshot_locked'
  | 'seat_limit'
  /** device-exchange (Plan 3C): what a genuine Clerk account is to Quart, so the desktop can say why. */
  | 'account_incomplete'
  | 'account_deactivated'
  | 'seller_account'
  /** Clerk could not be reached to check a session token (503). */
  | 'clerk_unavailable';

export class AppError extends Error {
  constructor(
    public code: AppErrorCode | (string & {}),
    public status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503,
  ) {
    super(code);
    this.name = 'AppError';
  }
}

/** The counts the seat-limit message shows. Never personal data. */
export interface SeatLimitDetails {
  used: number;
  seats: number;
}

/**
 * 409 `seat_limit`: a new invite would take a seat the company's plan doesn't have. The counts
 * for its message and its audit row are part of its type, so neither can go without them.
 */
export class SeatLimitError extends AppError {
  readonly details: SeatLimitDetails;
  constructor(used: number, seats: number) {
    super('seat_limit', 409);
    this.details = { used, seats };
  }
}

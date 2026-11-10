export const SESSION_COOKIE = 'quart_session';

export type AppErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'company_read_only'
  | 'validation'
  | 'overlap'
  | 'entry_closed'
  | 'already_member'
  | 'invite_expired'
  | 'invite_used'
  | 'email_taken'
  | 'last_owner'
  | 'role_not_manager'
  | 'screenshots_disabled'
  | 'screenshot_limit'
  | 'screenshot_registered'
  | 'screenshot_block_open'
  | 'screenshot_locked'
  | 'seat_limit';

/** What a refusal's message needs, e.g. `{ used, seats }` for `seat_limit`. Never personal data. */
export type AppErrorDetails = Readonly<Record<string, string | number>>;

export class AppError extends Error {
  constructor(
    public code: AppErrorCode | (string & {}),
    public status: 400 | 401 | 403 | 404 | 409 | 413 | 422,
    public details?: AppErrorDetails,
  ) {
    super(code);
    this.name = 'AppError';
  }
}

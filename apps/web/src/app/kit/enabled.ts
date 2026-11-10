/**
 * /kit is a developer page: on in development and tests, in production only when
 * QUART_SHOW_KIT is set (for screenshots against a production build).
 */
export function kitEnabled(env: { NODE_ENV?: string; QUART_SHOW_KIT?: string }): boolean {
  return env.NODE_ENV !== 'production' || Boolean(env.QUART_SHOW_KIT);
}

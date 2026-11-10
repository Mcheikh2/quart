/**
 * /kit is a developer page: on in development and tests, in production only when
 * QUART_SHOW_KIT is `1` or `true` (for screenshots against a production build). Any other value,
 * `0` included, leaves it off.
 */
export function kitEnabled(env: { NODE_ENV?: string; QUART_SHOW_KIT?: string }): boolean {
  return env.NODE_ENV !== 'production' || env.QUART_SHOW_KIT === '1' || env.QUART_SHOW_KIT === 'true';
}

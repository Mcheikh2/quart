/** The app's public address, without a trailing slash. */
export const APP_URL = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

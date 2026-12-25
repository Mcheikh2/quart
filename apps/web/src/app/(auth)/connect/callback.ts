import type { ConnectRequest } from './request';

/** The app's own address on this computer, with the answer. The browser is sent nowhere else. */
export function callbackUrl(request: ConnectRequest, answer: { code: string } | { error: 'cancelled' }): string {
  return `http://127.0.0.1:${request.port}/callback?${new URLSearchParams({ ...answer, state: request.state })}`;
}

/** Leaves the page for good: it is spent, so Back doesn't return to it. */
export function leaveTo(url: string): void {
  window.location.replace(url);
}

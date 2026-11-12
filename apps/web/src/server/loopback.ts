/**
 * Whether a request's `Host` names this machine's loopback: `localhost`, `127.0.0.1` or `[::1]`,
 * with or without a port. Fake mode (`QUART_FAKE_CLERK=1`) answers such requests only, so a
 * development server reachable on the network doesn't hand its forgeable fake sessions to anyone
 * on it. The header is the client's word, so this is a partial guard: fake mode is run bound to
 * loopback too (`next dev -H 127.0.0.1`).
 */
export function isLoopbackHost(host: string | null | undefined): boolean {
  const value = host?.trim().toLowerCase() ?? '';
  if (!value) return false;
  let name: string;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return false;
    const rest = value.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return false;
    name = value.slice(0, end + 1);
  } else {
    const parts = value.split(':');
    if (parts.length > 2 || (parts.length === 2 && !/^\d+$/.test(parts[1]!))) return false;
    name = parts[0]!;
  }
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]';
}

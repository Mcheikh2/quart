/**
 * What the desktop app puts in the address it opens in the person's browser (RFC 8252 and 7636):
 *
 *     /connect?port=51234&state=…&challenge=…&device=PC-SARA&platform=windows
 *
 * Anyone can write such an address, so it is read here and nowhere else, by the page, by its
 * action and for the log-in's `next`.
 */
import { z } from 'zod';
import { BASE64URL_32_BYTES, deviceInfoSchema, type Platform } from '@quart/shared';

export interface ConnectRequest {
  /** Where the app listens, on 127.0.0.1. */
  port: string;
  /** Given back as it came, so the app knows the answer is to its own question. */
  state: string;
  /** The SHA-256 of the secret the app keeps for the exchange. */
  challenge: string;
  /** The computer's name, as the person sees it. */
  device: string;
  platform: Platform;
}

const FIELDS = ['port', 'state', 'challenge', 'device', 'platform'] as const;

const addressSchema = z.object({
  port: z
    .string()
    .regex(/^[1-9]\d{3,4}$/)
    .refine((port) => Number(port) >= 1024 && Number(port) <= 65535),
  state: z.string().regex(BASE64URL_32_BYTES),
  challenge: z.string().regex(BASE64URL_32_BYTES),
  device: z.string(),
  platform: z.string(),
});

/** Control characters, and the invisible ones that hide or reverse part of a name. */
const UNSEEN = /[\p{Cc}\p{Cf}]/gu;

/** The request, or null when anything is missing, repeated or out of its form. Other fields are dropped. */
export function readConnectRequest(input: unknown): ConnectRequest | null {
  const address = addressSchema.safeParse(input);
  if (!address.success) return null;
  const { port, state, challenge } = address.data;
  const computer = deviceInfoSchema.safeParse({
    deviceName: address.data.device.replace(UNSEEN, ''),
    platform: address.data.platform,
  });
  if (!computer.success) return null;
  return { port, state, challenge, device: computer.data.deviceName, platform: computer.data.platform };
}

/** The page's address for this request. */
export function connectPath(request: ConnectRequest): string {
  return `/connect?${new URLSearchParams(FIELDS.map((name) => [name, request[name]]))}`;
}

/** The log-in that comes back to this request. */
export function loginPath(request: ConnectRequest): string {
  return `/login?next=${encodeURIComponent(connectPath(request))}`;
}

/**
 * Where the log-in goes on to: only this page, for a request it would accept, else null. The
 * address is written again from the values read, never passed on as it came, so there is nothing
 * in it that could lead to another site or another page.
 */
export function nextAfterLogin(next: unknown): string | null {
  const page = '/connect?';
  if (typeof next !== 'string' || !next.startsWith(page)) return null;
  const query = new URLSearchParams(next.slice(page.length));
  if (FIELDS.some((name) => query.getAll(name).length !== 1)) return null;
  const request = readConnectRequest(Object.fromEntries(query));
  return request && connectPath(request);
}

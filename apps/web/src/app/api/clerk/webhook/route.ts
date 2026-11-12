import { getClerk } from '@/server/auth/clerk';
import type { ClerkEvent } from '@/server/auth/clerk-types';
import { handleClerkEvent } from '@/server/clerk-webhooks';
import { getDb } from '@/server/db/client';

/**
 * Clerk's webhooks (spec §4.3), signed with CLERK_WEBHOOK_SIGNING_SECRET (Svix). A request that
 * isn't signed by Clerk is a 400 and nothing is read or written; a known event is handled
 * (idempotently: Clerk retries until it gets a 2xx); any other event type is acknowledged with 200.
 * A failure while handling is a 500, so Clerk delivers it again.
 */
export async function POST(req: Request): Promise<Response> {
  const clerk = getClerk();
  let event: ClerkEvent;
  try {
    event = await clerk.verifyWebhook(req);
  } catch {
    return Response.json({ error: 'invalid_signature' }, { status: 400 });
  }
  try {
    await handleClerkEvent(await getDb(), event, new Date());
  } catch (err) {
    console.error('[clerk webhook] failed to handle', event.type, err);
    return Response.json({ error: 'internal' }, { status: 500 });
  }
  return Response.json({ ok: true });
}

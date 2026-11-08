import { AppError } from '@/server/errors';
import { apiRoute } from '@/server/http';
import { openLocalObject, signingSecret } from '@/server/storage/local-store';
import { assertValidKey } from '@/server/storage/object-store';
import { verifyToken } from '@/server/storage/signing';

interface GetPayload {
  op: string;
  key: string;
  exp: number;
}

/** Serves an object for the local driver's signed download links. */
export const GET = apiRoute<{ params: Promise<{ token: string }> }>(async (_req, ctx) => {
  const { token } = await ctx.params;
  const p = verifyToken<GetPayload>(token, signingSecret(), new Date());
  if (!p || p.op !== 'get') throw new AppError('forbidden', 403);
  try {
    assertValidKey(p.key);
  } catch {
    throw new AppError('forbidden', 403);
  }
  const obj = await openLocalObject(p.key);
  if (!obj) throw new AppError('not_found', 404);
  return new Response(obj.stream, {
    status: 200,
    headers: {
      'Content-Type': 'image/webp',
      'Content-Length': String(obj.bytes),
      'Cache-Control': 'private, max-age=300',
    },
  });
});

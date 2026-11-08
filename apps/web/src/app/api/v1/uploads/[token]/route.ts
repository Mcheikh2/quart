import { AppError } from '@/server/errors';
import { apiRoute } from '@/server/http';
import { signingSecret, writeLocalObject } from '@/server/storage/local-store';
import { assertValidKey } from '@/server/storage/object-store';
import { verifyToken } from '@/server/storage/signing';

interface PutPayload {
  op: string;
  key: string;
  contentType: string;
  maxBytes: number;
  exp: number;
}

/** Receiver for the local driver's signed upload links (S3 uploads go straight to the bucket). */
export const PUT = apiRoute<{ params: Promise<{ token: string }> }>(async (req, ctx) => {
  const { token } = await ctx.params;
  const p = verifyToken<PutPayload>(token, signingSecret(), new Date());
  if (!p || p.op !== 'put') throw new AppError('forbidden', 403);
  try {
    assertValidKey(p.key);
  } catch {
    throw new AppError('forbidden', 403);
  }
  const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (type !== p.contentType) throw new AppError('forbidden', 403);
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > p.maxBytes) throw new AppError('payload_too_large', 413);
  await writeLocalObject(p.key, req.body, p.maxBytes);
  return new Response(null, { status: 200 });
});

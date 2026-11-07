/**
 * Glue between Next route handlers and the services: authentication, body reading and the
 * error contract of `/api/v1`. Errors are always `{ error: code }`:
 * an `AppError` keeps its code and status, a schema failure is 422 `validation`, and anything
 * else is 500 `internal`, logged here and never echoed to the client.
 */
import { ZodError, type z } from 'zod';
import { viewerFromToken, type Viewer } from '@/server/auth/viewer';
import { getDb, type Db } from '@/server/db/client';
import { AppError } from '@/server/errors';

export const MAX_BODY_BYTES = 256 * 1024;

export function errorResponse(err: unknown): Response {
  if (err instanceof AppError) return Response.json({ error: err.code }, { status: err.status });
  if (err instanceof ZodError) return Response.json({ error: 'validation' }, { status: 422 });
  console.error('[api] unexpected error', err);
  return Response.json({ error: 'internal' }, { status: 500 });
}

/**
 * A Next route handler. `C` is the route context (`{ params: Promise<…> }` for a dynamic
 * segment); a route without one may be called with the request alone.
 */
export type RouteHandler<C> = unknown extends C
  ? (req: Request, ctx?: unknown) => Promise<Response>
  : (req: Request, ctx: C) => Promise<Response>;

/** Wraps a public route so every failure follows the error contract. */
export function apiRoute<C = unknown>(
  handler: (req: Request, ctx: C) => Promise<Response>,
): RouteHandler<C> {
  const route = async (req: Request, ctx: C): Promise<Response> => {
    try {
      return await handler(req, ctx);
    } catch (err) {
      return errorResponse(err);
    }
  };
  return route as RouteHandler<C>;
}

/** The token of an `Authorization: Bearer <token>` header, if any. */
export function bearerToken(req: Request): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('authorization') ?? '');
  return match ? match[1]! : null;
}

/**
 * A route for the desktop app and extension: requires a live *device* session
 * (a web session token is refused) and an active membership, else 401 `unauthorized`.
 */
export function withDevice<C = unknown>(
  handler: (req: Request, viewer: Viewer, db: Db, ctx: C) => Promise<Response>,
): RouteHandler<C> {
  return apiRoute<C>(async (req, ctx) => {
    const token = bearerToken(req);
    if (!token) throw new AppError('unauthorized', 401);
    const db = await getDb();
    const viewer = await viewerFromToken(db, token, new Date(), { kind: 'device' });
    if (!viewer) throw new AppError('unauthorized', 401);
    return handler(req, viewer, db, ctx);
  });
}

/** Reads at most `MAX_BODY_BYTES`, whatever Content-Length claims. */
async function readCappedText(req: Request): Promise<string> {
  if (Number(req.headers.get('content-length')) > MAX_BODY_BYTES) {
    throw new AppError('validation', 422);
  }
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new AppError('validation', 422);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new AppError('validation', 422);
  }
}

/** Parses a JSON body against a schema; a missing, oversized or malformed body is 422. */
export async function readJson<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  const text = await readCappedText(req);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new AppError('validation', 422);
  }
  return schema.parse(data);
}

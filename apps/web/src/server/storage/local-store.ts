import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { APP_URL } from '@/server/env';
import { AppError } from '@/server/errors';
import { packageRoot } from '@/server/package-root';
import { assertValidKey, type ObjectStore } from '@/server/storage/object-store';
import { signToken } from '@/server/storage/signing';

export function signingSecret(): string {
  const s = process.env.STORAGE_SIGNING_SECRET;
  if (!s) throw new Error('STORAGE_SIGNING_SECRET is required');
  return s;
}

function rootDir(): string {
  const dir = process.env.STORAGE_LOCAL_DIR ?? './.data/objects';
  return isAbsolute(dir) ? dir : resolve(packageRoot(), dir);
}

/** Absolute path for a key; validates the key first and asserts the result stays inside the root. */
function pathFor(key: string): string {
  assertValidKey(key);
  const root = resolve(rootDir());
  const full = resolve(root, key);
  if (!full.startsWith(root + sep)) throw new Error('Invalid object key');
  return full;
}

/** Streams `body` to disk (tmp file in the same directory, then rename). Throws 413 past maxBytes. */
export async function writeLocalObject(
  key: string,
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<void> {
  const target = pathFor(key);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  const fh = await open(tmp, 'w');
  let total = 0;
  try {
    if (body) {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AppError('payload_too_large', 413);
        }
        await fh.write(value);
      }
    }
    await fh.close();
    await rename(tmp, target);
  } catch (err) {
    await fh.close().catch(() => {});
    await rm(tmp, { force: true });
    throw err;
  }
}

/** A web stream of the object and its size, or null if it does not exist. */
export async function openLocalObject(
  key: string,
): Promise<{ stream: ReadableStream<Uint8Array>; bytes: number } | null> {
  const path = pathFor(key);
  try {
    const s = await stat(path);
    if (!s.isFile()) return null;
    return { stream: Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>, bytes: s.size };
  } catch {
    return null;
  }
}

export function createLocalStore(): ObjectStore {
  return {
    async presignPut(key, opts) {
      pathFor(key);
      const exp = Math.floor(Date.now() / 1000) + opts.expiresInSeconds;
      const token = signToken(
        { op: 'put', key, contentType: opts.contentType, maxBytes: opts.maxBytes, exp },
        signingSecret(),
      );
      return { url: `${APP_URL}/api/v1/uploads/${token}`, headers: { 'Content-Type': opts.contentType } };
    },
    async presignGet(key, expiresInSeconds) {
      pathFor(key);
      const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
      return `${APP_URL}/api/v1/files/${signToken({ op: 'get', key, exp }, signingSecret())}`;
    },
    async head(key) {
      try {
        const s = await stat(pathFor(key));
        return s.isFile() ? { bytes: s.size } : null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    async delete(key) {
      await rm(pathFor(key), { force: true });
    },
  };
}

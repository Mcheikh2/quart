import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'quart-test-objects-'));
process.env.STORAGE_DRIVER = 'local';
process.env.STORAGE_LOCAL_DIR = root;
process.env.STORAGE_SIGNING_SECRET = 'test-secret';

const { signToken, verifyToken } = await import('@/server/storage/signing');
const { getObjectStore, setObjectStoreForTests } = await import('@/server/storage/object-store');
const { createS3Store } = await import('@/server/storage/s3-store');
const { PUT } = await import('@/app/api/v1/uploads/[token]/route');
const { GET } = await import('@/app/api/v1/files/[token]/route');

const U = '11111111-1111-4111-8111-111111111111';
const key = `${U}/${U}/20261108T101000Z/${U}.webp`;
const thumbKey = `${U}/${U}/20261108T101000Z/${U}-thumb.webp`;
const bytes = new Uint8Array(1000).fill(7);

const tokenOf = (url: string) => url.slice(url.lastIndexOf('/') + 1);
const ctx = (url: string) => ({ params: Promise.resolve({ token: tokenOf(url) }) });
const put = (url: string, body: Uint8Array, headers: Record<string, string> = { 'Content-Type': 'image/webp' }) =>
  PUT(new Request(url, { method: 'PUT', body: body as BodyInit, headers }), ctx(url));

beforeAll(() => setObjectStoreForTests(null));
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(async () => {
  await getObjectStore().delete(key);
  await getObjectStore().delete(thumbKey);
});

describe('signing', () => {
  const now = new Date('2026-11-08T10:00:00Z');
  const exp = Math.floor(now.getTime() / 1000) + 60;
  it('sign/verify round-trip', () => {
    const t = signToken({ op: 'get', key: 'k', exp }, 's');
    expect(verifyToken(t, 's', now)).toEqual({ op: 'get', key: 'k', exp });
  });
  it('tampered token rejected', () => {
    const t = signToken({ op: 'get', key: 'k', exp }, 's');
    const [p, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ op: 'put', key: 'k', exp })).toString('base64url');
    expect(verifyToken(`${forged}.${sig}`, 's', now)).toBeNull();
    expect(verifyToken(`${p}.${sig}x`, 's', now)).toBeNull();
    expect(verifyToken(t, 'other', now)).toBeNull();
    expect(verifyToken('garbage', 's', now)).toBeNull();
  });
  it('expired token rejected', () => {
    const t = signToken({ op: 'get', key: 'k', exp }, 's');
    expect(verifyToken(t, 's', new Date(now.getTime() + 61_000))).toBeNull();
  });
});

describe('local store', () => {
  it('presignPut then PUT writes the file and head returns its size', async () => {
    const store = getObjectStore();
    const { url, headers } = await store.presignPut(key, { contentType: 'image/webp', maxBytes: 2000, expiresInSeconds: 60 });
    expect(url).toContain('/api/v1/uploads/');
    expect(headers['Content-Type']).toBe('image/webp');
    expect(await store.head(key)).toBeNull();
    const res = await put(url, bytes, headers);
    expect(res.status).toBe(200);
    expect(await store.head(key)).toEqual({ bytes: 1000 });
  });

  it('PUT larger than maxBytes -> 413 and nothing written', async () => {
    const store = getObjectStore();
    const { url } = await store.presignPut(key, { contentType: 'image/webp', maxBytes: 500, expiresInSeconds: 60 });
    const res = await put(url, bytes);
    expect(res.status).toBe(413);
    expect(await store.head(key)).toBeNull();
  });

  it('wrong content-type -> 403', async () => {
    const store = getObjectStore();
    const { url } = await store.presignPut(key, { contentType: 'image/webp', maxBytes: 2000, expiresInSeconds: 60 });
    const res = await put(url, bytes, { 'Content-Type': 'image/png' });
    expect(res.status).toBe(403);
    expect(await store.head(key)).toBeNull();
  });

  it('expired or foreign tokens -> 403; a get token cannot PUT', async () => {
    const store = getObjectStore();
    const { url } = await store.presignPut(key, { contentType: 'image/webp', maxBytes: 2000, expiresInSeconds: -5 });
    expect((await put(url, bytes)).status).toBe(403);
    const get = await store.presignGet(key, 60);
    expect((await put(get, bytes)).status).toBe(403);
  });

  it('content-type with parameters -> 403', async () => {
    const { url } = await getObjectStore().presignPut(key, { contentType: 'image/webp', maxBytes: 2000, expiresInSeconds: 60 });
    expect((await put(url, bytes, { 'Content-Type': 'image/webp; charset=x' })).status).toBe(403);
  });

  it('key with .. rejected', async () => {
    const store = getObjectStore();
    const bad = `${U}/${U}/../${U}.webp`;
    await expect(store.presignPut(bad, { contentType: 'image/webp', maxBytes: 10, expiresInSeconds: 60 })).rejects.toThrow();
    await expect(store.head('../../etc/passwd')).rejects.toThrow();
    // a validly signed token carrying a bad key is still refused by the route
    const t = signToken({ op: 'put', key: bad, contentType: 'image/webp', maxBytes: 10, exp: Math.floor(Date.now() / 1000) + 60 }, 'test-secret');
    expect((await put(`http://x/api/v1/uploads/${t}`, bytes)).status).toBe(403);
  });

  it('presignGet URL serves the bytes', async () => {
    const store = getObjectStore();
    const up = await store.presignPut(key, { contentType: 'image/webp', maxBytes: 2000, expiresInSeconds: 60 });
    await put(up.url, bytes);
    const url = await store.presignGet(key, 60);
    expect(url).toContain('/api/v1/files/');
    const res = await GET(new Request(url), ctx(url));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it('GET of a missing object or bad token -> 404 / 403', async () => {
    const url = await getObjectStore().presignGet(key, 60);
    expect((await GET(new Request(url), ctx(url))).status).toBe(404);
    expect((await GET(new Request('http://x/y'), { params: Promise.resolve({ token: 'nope' }) })).status).toBe(403);
  });

  it('delete removes the file', async () => {
    const store = getObjectStore();
    const up = await store.presignPut(key, { contentType: 'image/webp', maxBytes: 2000, expiresInSeconds: 60 });
    await put(up.url, bytes);
    await store.delete(key);
    expect(await store.head(key)).toBeNull();
    await store.delete(key); // idempotent
  });
});

describe('s3 store', () => {
  it('presigns a URL containing the bucket and key', async () => {
    const store = createS3Store({
      endpoint: 'http://127.0.0.1:9',
      bucket: 'quart-test',
      region: 'auto',
      accessKeyId: 'AK',
      secretAccessKey: 'SK',
    });
    const up = await store.presignPut(key, { contentType: 'image/webp', maxBytes: 2000, expiresInSeconds: 60 });
    expect(up.url).toContain('quart-test');
    expect(up.url).toContain(key);
    expect(up.url).toContain('X-Amz-Signature');
    const q = new URL(up.url).searchParams;
    expect([...q.keys()].filter((k) => k.toLowerCase().startsWith('x-amz-checksum') || k.toLowerCase() === 'x-amz-sdk-checksum-algorithm')).toEqual([]);
    expect(q.get('X-Amz-SignedHeaders')).toBe('content-type;host');
    expect(up.headers['Content-Type']).toBe('image/webp');
    const get = await store.presignGet(key, 60);
    expect(get).toContain('quart-test');
    expect(get).toContain(key);
    expect(new URL(get).searchParams.get('response-content-type')).toBe('image/webp');
  });
});

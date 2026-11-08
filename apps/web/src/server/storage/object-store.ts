import { createLocalStore } from '@/server/storage/local-store';
import { createS3Store } from '@/server/storage/s3-store';

export interface ObjectStore {
  presignPut(
    key: string,
    opts: { contentType: 'image/webp'; maxBytes: number; expiresInSeconds: number },
  ): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(key: string, expiresInSeconds: number): Promise<string>;
  head(key: string): Promise<{ bytes: number } | null>;
  delete(key: string): Promise<void>;
}

/** `<companyId>/<memberId>/<block start>/<screenshotId>[-thumb].webp` */
export const KEY_PATTERN = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9TZ-]+\/[0-9a-f-]{36}(-thumb)?\.webp$/;

export function assertValidKey(key: string): void {
  if (key.includes('..') || !KEY_PATTERN.test(key)) throw new Error('Invalid object key');
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

let current: ObjectStore | null = null;

export function getObjectStore(): ObjectStore {
  if (current) return current;
  const driver = process.env.STORAGE_DRIVER ?? 'local';
  if (driver === 'local') {
    current = createLocalStore();
  } else if (driver === 's3') {
    current = createS3Store({
      endpoint: process.env.S3_ENDPOINT || undefined,
      bucket: required('S3_BUCKET'),
      region: process.env.S3_REGION || 'auto',
      accessKeyId: required('S3_ACCESS_KEY_ID'),
      secretAccessKey: required('S3_SECRET_ACCESS_KEY'),
    });
  } else {
    throw new Error(`Unsupported STORAGE_DRIVER: ${driver}`);
  }
  return current;
}

export function setObjectStoreForTests(store: ObjectStore | null): void {
  current = store;
}

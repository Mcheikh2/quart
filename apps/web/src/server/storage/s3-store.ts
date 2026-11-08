import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { assertValidKey, type ObjectStore } from '@/server/storage/object-store';

export interface S3Config {
  endpoint?: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * S3 / Cloudflare R2 driver. Path-style addressing keeps R2 and local S3 emulators working.
 * Content-Type is a signed header, so the uploader must send exactly image/webp.
 * Note: a presigned PUT cannot cap the size, so ContentLength is deliberately not signed (signing
 * it would force the upload to be exactly maxBytes); the size is checked with head() afterwards.
 */
export function createS3Store(cfg: S3Config): ObjectStore {
  const client = new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint,
    forcePathStyle: true,
    // Without these the SDK signs a CRC32 of an empty body into the URL and S3/R2 reject real uploads.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  });
  const Bucket = cfg.bucket;
  return {
    async presignPut(key, opts) {
      assertValidKey(key);
      const url = await getSignedUrl(
        client,
        new PutObjectCommand({ Bucket, Key: key, ContentType: opts.contentType }),
        { expiresIn: opts.expiresInSeconds, signableHeaders: new Set(['content-type']) },
      );
      return { url, headers: { 'Content-Type': opts.contentType } };
    },
    async presignGet(key, expiresInSeconds) {
      assertValidKey(key);
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key: key, ResponseContentType: 'image/webp' }), { expiresIn: expiresInSeconds });
    },
    async head(key) {
      assertValidKey(key);
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return { bytes: out.ContentLength ?? 0 };
      } catch (err) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
    async delete(key) {
      assertValidKey(key);
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
  };
}

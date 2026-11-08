import { describe, expect, it } from 'vitest';
import { documentLocale } from '@/app/document-locale';
import { errorDigest } from '@/app/StatusPage';

describe('documentLocale (error pages pick their language on the client)', () => {
  it('follows <html lang>, which the root layout sets from the request', () => {
    expect(documentLocale('fr', 'en-US')).toBe('fr');
    expect(documentLocale('en', 'fr-FR')).toBe('en');
    expect(documentLocale('fr-CA', undefined)).toBe('fr');
  });

  it("falls back to the browser's language, then English", () => {
    expect(documentLocale('', 'fr-FR')).toBe('fr');
    expect(documentLocale(undefined, 'de-DE')).toBe('en');
    expect(documentLocale(undefined, undefined)).toBe('en');
  });
});

describe('errorDigest', () => {
  it("reads the digest of a server error, and nothing else's", () => {
    expect(errorDigest(Object.assign(new Error('x'), { digest: '2412037853' }))).toBe('2412037853');
    expect(errorDigest(new Error('x'))).toBeUndefined();
    expect(errorDigest({ digest: 42 })).toBeUndefined();
    expect(errorDigest('boom')).toBeUndefined();
    expect(errorDigest(null)).toBeUndefined();
  });
});

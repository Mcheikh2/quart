import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real argon2 hash, watched, so one call can be made to fail.
vi.mock('@/server/auth/password', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/server/auth/password')>();
  return { ...real, hashPassword: vi.fn(real.hashPassword) };
});

import { hashPassword } from '@/server/auth/password';
import { loginWithPassword } from '@/server/auth/sessions';
import { closeDb, type Db } from '@/server/db/client';
import { createTestDb } from './helpers/db';

describe('the dummy hash an unknown email is checked against', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  it('is not cached when computing it fails, and is cached once it works', async () => {
    vi.mocked(hashPassword).mockRejectedValueOnce(new Error('argon2 unavailable'));
    await expect(loginWithPassword(db, 'nobody@example.com', 'whatever-1')).rejects.toThrow(
      'argon2 unavailable',
    );
    // The next attempt computes it again instead of replaying the failure.
    await expect(loginWithPassword(db, 'nobody@example.com', 'whatever-2')).resolves.toBeNull();
    expect(hashPassword).toHaveBeenCalledTimes(2);
    await expect(loginWithPassword(db, 'nobody@example.com', 'whatever-3')).resolves.toBeNull();
    expect(hashPassword).toHaveBeenCalledTimes(2);
  });
});

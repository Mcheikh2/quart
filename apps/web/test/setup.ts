/**
 * Runs before each test file (vitest `setupFiles`). Mail sent by tests goes to a fresh temp
 * outbox of the file's own, never into apps/web/.mail-outbox, and is deleted afterwards.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const outbox = mkdtempSync(join(tmpdir(), 'quart-test-mail-'));
process.env.MAIL_OUTBOX_DIR = outbox;

afterAll(() => {
  rmSync(outbox, { recursive: true, force: true });
});

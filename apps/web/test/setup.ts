/**
 * Runs before each test file (vitest `setupFiles`). Mail sent by tests goes to a fresh temp
 * outbox of the file's own, never into apps/web/.mail-outbox, and is deleted afterwards; the
 * dev transport's "[mail] to=…" line stays out of the test output.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const outbox = mkdtempSync(join(tmpdir(), 'quart-test-mail-'));
process.env.MAIL_OUTBOX_DIR = outbox;

const log = console.log;
console.log = (...args: unknown[]) => {
  if (typeof args[0] === 'string' && args[0].startsWith('[mail] ')) return;
  log(...args);
};

afterAll(() => {
  console.log = log;
  rmSync(outbox, { recursive: true, force: true });
});

/**
 * Creates a seller account (a super-admin) in DATABASE_URL (from .env.local):
 *
 *   pnpm --filter @quart/web superadmin:create -- --email seller@quart.app --name "Yassine Amri"
 *
 * - The password is asked twice and never echoed (nor taken from the command line, where it would
 *   stay in the shell's history). Piped input works too, one line each, for scripts.
 * - Two-step sign-in is set up at the first sign-in, at /admin/login.
 * - It doesn't migrate: on a fresh database run `pnpm --filter @quart/web db:migrate` first.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createSuperAdmin } from '../src/server/admin/accounts';
import { MIN_PASSWORD_LENGTH } from '../src/server/companies';
import { closeDb, createDb } from '../src/server/db/client';
import { APP_URL } from '../src/server/env';
import { AppError } from '../src/server/errors';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  const value = i === -1 ? undefined : process.argv[i + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

/** Asks both password lines on one reader (so piped lines aren't lost), echoing nothing typed. */
async function askPasswordTwice(): Promise<[string, string]> {
  const tty = Boolean(process.stdin.isTTY);
  let muted = false;
  // In a terminal, readline echoes each key to its output: muted while a password is typed.
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stdout.write(chunk, encoding);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: tty });
  rl.on('SIGINT', () => {
    rl.close();
    process.stdout.write('\n');
    process.exit(130);
  });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (prompt: string): Promise<string> => {
    process.stdout.write(prompt);
    muted = true;
    const next = await lines.next();
    muted = false;
    process.stdout.write('\n');
    if (next.done) throw new Error('No password was given.');
    return next.value;
  };
  try {
    return [await ask('Password: '), await ask('Password again: ')];
  } finally {
    rl.close();
  }
}

async function main(): Promise<number> {
  const envFile = join(fileURLToPath(new URL('..', import.meta.url)), '.env.local');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const email = arg('email');
  const name = arg('name');
  if (!email || !name) {
    console.error('Usage: pnpm --filter @quart/web superadmin:create -- --email <address> --name "<full name>"');
    return 2;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set (in apps/web/.env.local or the environment).');
    return 2;
  }

  const [password, again] = await askPasswordTwice();
  if (password !== again) {
    console.error('The two passwords differ. Nothing was created.');
    return 1;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.error(`The password needs at least ${MIN_PASSWORD_LENGTH} characters. Nothing was created.`);
    return 1;
  }

  const db = await createDb(url);
  try {
    const { userId } = await createSuperAdmin(db, { email, name, password });
    console.log(`Seller account created for ${email.trim().toLowerCase()} (${userId}).`);
    console.log(`Sign in at ${APP_URL}/admin/login to set up two-step verification.`);
    return 0;
  } catch (err) {
    if (err instanceof AppError && err.code === 'email_taken') {
      console.error('An account already uses this email (seller or customer). Nothing was created.');
      return 1;
    }
    if (err instanceof AppError && err.code === 'validation') {
      console.error('Check the email and the name. Nothing was created.');
      return 1;
    }
    throw err;
  } finally {
    await closeDb(db);
  }
}

process.exitCode = await main();

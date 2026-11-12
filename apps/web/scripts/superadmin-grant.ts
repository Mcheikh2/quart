/**
 * Gives seller access (a Quart super-admin with no membership, spec §5.3) to the Clerk account of
 * an address, in DATABASE_URL (from .env.local; default pglite://./.data/dev):
 *
 *   pnpm --filter @quart/web superadmin:grant -- --email seller@quart.app [--name "Yassine Amri"]
 *
 * - It runs in a real terminal only. Seller access is given by a person, and the password of a new
 *   Clerk account is typed there, never echoed, never on the command line (it would stay in the
 *   shell's history).
 * - Clerk is the real one with the keys in .env.local (its Backend API makes the account, with the
 *   address verified), or fake mode's with QUART_FAKE_CLERK=1 (every address is an account there,
 *   with the demo password).
 * - Then: sign in at /admin/login and set up the authenticator (/admin/setup).
 * - It doesn't migrate: on a fresh database run `pnpm --filter @quart/web db:migrate` first. A local
 *   PGlite database takes one process at a time: stop `pnpm dev` first.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { grantSuperAdmin, type GrantRefusal } from '../src/server/admin/grant';
import { getClerk } from '../src/server/auth/clerk';
import type { ClerkSeam } from '../src/server/auth/clerk-types';
import { closeDb, createDb, type Db } from '../src/server/db/client';
import { APP_URL } from '../src/server/env';

const USAGE = 'Usage: pnpm --filter @quart/web superadmin:grant -- --email <address> [--name "<full name>"]';

/** What the command needs from the outside, so a test can play the terminal. */
export interface GrantIo {
  /** stdin and stdout are a terminal (TTY). */
  interactive: boolean;
  /** Asks for a line without echoing it. */
  askHidden(prompt: string): Promise<string>;
  out(line: string): void;
  err(line: string): void;
  db(): Promise<Db>;
  clerk(): ClerkSeam;
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  const value = i === -1 ? undefined : argv[i + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

const REFUSED: Record<Exclude<GrantRefusal, 'no_password'>, (email: string) => string> = {
  invalid_email: (email) => `"${email}" is not an email address. Nothing was changed.`,
  member: (email) => `${email} belongs to a company member: a seller has no membership. Nothing was changed.`,
  unverified: (email) => `Clerk's account for ${email} doesn't have it as its verified primary address. Nothing was changed.`,
  linked_elsewhere: () => 'That Clerk account already signs in as another Quart user. Nothing was changed.',
};

/** A Clerk Backend API refusal in its own words (a weak or breached password, say), or the error. */
function describe(err: unknown): string {
  const first = (err as { errors?: Array<{ longMessage?: string; message?: string }> } | null)?.errors?.[0];
  return first?.longMessage ?? first?.message ?? (err instanceof Error ? err.message : String(err));
}

export async function superadminGrant(argv: string[], io: GrantIo): Promise<number> {
  const email = arg(argv, 'email')?.trim();
  if (!email) {
    io.err(USAGE);
    return 2;
  }
  if (!io.interactive) {
    io.err('superadmin:grant runs in a real terminal only: seller access is given by a person, and a new account\'s password is typed there.');
    return 2;
  }

  const newPassword = async (): Promise<string | null> => {
    io.out(`Clerk has no account for ${email}. Choose its password (at least 10 characters; it is not shown).`);
    const password = await io.askHidden('Password: ');
    const again = await io.askHidden('Password again: ');
    if (password === again) return password;
    io.err('The two passwords differ. Nothing was created.');
    return null;
  };

  let result: Awaited<ReturnType<typeof grantSuperAdmin>>;
  try {
    result = await grantSuperAdmin(await io.db(), io.clerk(), { email, name: arg(argv, 'name') }, newPassword);
  } catch (err) {
    io.err(`Nothing was granted: ${describe(err)}`);
    return 1;
  }
  if (!result.ok) {
    if (result.reason !== 'no_password') io.err(REFUSED[result.reason](email));
    return 1;
  }
  io.out(
    result.alreadySeller
      ? `${email} already has seller access.`
      : `Seller access granted to ${email}${result.createdClerkUser ? ' (a new Clerk account)' : ''}.`,
  );
  io.out(`Sign in now at ${APP_URL}/admin/login and set up the authenticator.`);
  return 0;
}

/* ---------- run from the command line ---------- */

/** One hidden line from the terminal: what is typed is not echoed. */
function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    let muted = false;
    const output = new Writable({
      write(chunk, encoding, done) {
        if (!muted) process.stdout.write(chunk, encoding);
        done();
      },
    });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    rl.on('SIGINT', () => {
      rl.close();
      process.stdout.write('\n');
      process.exit(130);
    });
    process.stdout.write(prompt);
    muted = true;
    rl.question('', (answer) => {
      muted = false;
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function main(): Promise<number> {
  const envFile = join(fileURLToPath(new URL('..', import.meta.url)), '.env.local');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  let db: Db | null = null;
  try {
    return await superadminGrant(process.argv.slice(2), {
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      askHidden,
      out: (line) => console.log(line),
      err: (line) => console.error(line),
      db: async () => (db = await createDb(process.env.DATABASE_URL ?? 'pglite://./.data/dev')),
      clerk: getClerk,
    });
  } finally {
    if (db) await closeDb(db);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();

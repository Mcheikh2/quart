import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export const APP_URL = (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

/**
 * Dev/test transport: writes the message as JSON into the outbox directory
 * (`MAIL_OUTBOX_DIR`, default `.mail-outbox`). This signature is the swap point
 * for a real provider in Plan 6.
 */
export async function sendMail(msg: MailMessage): Promise<void> {
  // Dev/test transport writing outside the bundle: tell Turbopack not to trace the project for it.
  const dir = resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.MAIL_OUTBOX_DIR ?? '.mail-outbox');
  await mkdir(dir, { recursive: true });
  const now = new Date();
  const file = `${now.getTime()}-${randomBytes(4).toString('hex')}.json`;
  await writeFile(
    resolve(dir, file),
    JSON.stringify(
      { to: msg.to, subject: msg.subject, text: msg.text, createdAt: now.toISOString() },
      null,
      2,
    ),
  );
  console.log(`[mail] to=${msg.to} subject=${JSON.stringify(msg.subject)} -> ${file}`);
}

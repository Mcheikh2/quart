import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sendMail } from '@/server/mailer';

describe('test mail', () => {
  it('goes to a temp outbox of its own, never apps/web/.mail-outbox', async () => {
    const dir = process.env.MAIL_OUTBOX_DIR;
    expect(dir).toBeTruthy();
    expect(resolve(dir!).startsWith(resolve(tmpdir()))).toBe(true);
    const appOutbox = resolve(__dirname, '..', '.mail-outbox');
    const before = existsSync(appOutbox) ? readdirSync(appOutbox).length : 0;
    await sendMail({ to: 'probe@example.com', subject: 'Probe', text: 'Probe' });
    expect(readdirSync(dir!).some((f) => f.endsWith('.json'))).toBe(true);
    expect(existsSync(appOutbox) ? readdirSync(appOutbox).length : 0).toBe(before);
    expect(join(dir!)).not.toBe(join(appOutbox));
  });
});

/**
 * Device simulator and reference client for the desktop app. Once it has a device key it uses
 * only the public /api/v1 endpoints and the @quart/shared types and schemas.
 *
 *   pnpm --filter @quart/web simulate:device -- --email sara@demo.quart --minutes 30 \
 *     [--base http://localhost:3000] [--keep-running]
 *
 * Gets a device key for `--email` from the dev-only `POST /api/dev/device-key` (no password and
 * no Clerk token), which answers only a development server in fake mode on a loopback address:
 * `QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1`. The real desktop trades its
 * Clerk sign-in for the key instead (`POST /api/v1/auth/device-exchange`). Then it starts a timer
 * on the first project/task from `me` that began `--minutes` ago (at most 7 days), uploads 10-minute
 * activity blocks for the span, sends a heartbeat, then stops the timer (or leaves it running with
 * --keep-running). Prints any rejected block. Exits 1 on any HTTP error or rejected block.
 */
import { randomUUID } from 'node:crypto';
import {
  blocksUploadSchema,
  deviceInfoSchema,
  entryUpsertSchema,
  heartbeatSchema,
  type BlocksUploadResponse,
  type DeviceLoginResponse,
  type EntryUpsert,
  type MeResponse,
} from '@quart/shared';
import { chunk, planBlocks } from './device-blocks';

const MAX_MINUTES = 7 * 24 * 60;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    where: string,
  ) {
    super(`${where} failed: HTTP ${status} ${code}`);
  }
}

async function main(): Promise<void> {
  const base = (arg('base') ?? 'http://localhost:3000').replace(/\/$/, '');
  const email = arg('email');
  const minutes = Number(arg('minutes') ?? 30);
  const keepRunning = process.argv.includes('--keep-running');
  if (!email || email.startsWith('--')) {
    throw new Error('Usage: --email <address> [--minutes 30] [--base url] [--keep-running]');
  }
  if (process.argv.includes('--password')) console.warn('--password is ignored: the dev key route needs none.');
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_MINUTES) {
    throw new Error(`--minutes must be between 1 and ${MAX_MINUTES} (7 days)`);
  }

  // Read by call() below before the key is assigned, so it cannot be a const.
  // eslint-disable-next-line prefer-const
  let token: string | undefined;
  async function call<T>(method: string, path: string, body?: unknown, prefix = '/api/v1'): Promise<T> {
    const res = await fetch(`${base}${prefix}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new HttpError(res.status, json.error ?? 'unknown_error', `${method} ${prefix}${path}`);
    return json as T;
  }

  const device = deviceInfoSchema.parse({ deviceName: 'Quart device simulator', platform: 'windows' });
  let session: DeviceLoginResponse;
  try {
    session = await call<DeviceLoginResponse>('POST', '/device-key', { email, ...device }, '/api/dev');
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) {
      throw new Error(
        `${base}/api/dev/device-key is not there: it answers only a development server in fake mode on a ` +
          'loopback address (QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1, then --base http://127.0.0.1:3000)',
      );
    }
    throw err;
  }
  token = session.token;
  const me: MeResponse = await call<MeResponse>('GET', '/me');
  const project = me.projects.find((p) => p.tasks.length > 0) ?? me.projects[0];
  if (!project) throw new Error('This account has no active project to track on');
  const task = project.tasks[0] ?? null;

  const now = new Date();
  const startedAt = new Date(now.getTime() - minutes * 60_000);
  const entryId = randomUUID();
  const entryUrl = `/entries/${entryId}`;
  const running: EntryUpsert = entryUpsertSchema.parse({
    projectId: project.id,
    taskId: task?.id ?? null,
    startedAt: startedAt.toISOString(),
    endedAt: null,
    source: 'desktop',
  });
  await call('PUT', entryUrl, running);

  const blocks = planBlocks({ entryId, start: startedAt, end: now });
  let accepted = 0;
  const rejected: string[] = [];
  let offset = 0;
  for (const batch of chunk(blocks)) {
    const body = blocksUploadSchema.parse({ blocks: batch });
    const res = await call<BlocksUploadResponse>('POST', '/blocks', body);
    accepted += res.accepted;
    // A real client drops `block_outside_entry` blocks after re-reading the entry's stored end
    // (GET /entries/:id); the simulator only reports them.
    for (const r of res.rejected) {
      rejected.push(`  block ${offset + r.index} (${batch[r.index]?.blockStart}): ${r.code}`);
    }
    offset += batch.length;
  }

  await call('POST', '/heartbeat', heartbeatSchema.parse({ platform: 'windows' }));

  if (!keepRunning) {
    await call('PUT', entryUrl, entryUpsertSchema.parse({ ...running, endedAt: now.toISOString() }));
  }

  console.log(
    [
      `${me.user.name} <${me.user.email}> (${me.membership.role}) at ${me.company.name}`,
      `project "${project.name}"${task ? `, task "${task.name}"` : ''}`,
      `entry ${entryId}: ${startedAt.toISOString()} -> ${keepRunning ? 'running' : now.toISOString()} (${minutes} min)`,
      `blocks accepted: ${accepted}/${blocks.length}, heartbeat sent`,
      ...(rejected.length ? ['blocks rejected:', ...rejected] : []),
    ].join('\n'),
  );
  if (rejected.length) process.exitCode = 1;
}

main().catch((err: unknown) => {
  if (err instanceof HttpError) console.error(`error: ${err.message}`);
  else console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

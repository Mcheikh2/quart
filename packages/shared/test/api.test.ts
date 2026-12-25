import { describe, expect, it } from 'vitest';
import {
  MAX_APPS_PER_BLOCK,
  MAX_BLOCKS_PER_UPLOAD,
  blockBatchSchema,
  blockUploadSchema,
  blocksUploadSchema,
  DEFAULT_DESKTOP_ORIGIN,
  DEVICE_EXCHANGE_ERRORS,
  deviceCodeSchema,
  deviceExchangeSchema,
  deviceInfoSchema,
  entryUpsertSchema,
  heartbeatSchema,
  type BlockUpload,
  type EntryUpsert,
} from '../src';
import * as shared from '../src';

const ID = '3f1c2a9e-8b7d-4c6e-9a5f-1e2d3c4b5a69';
const ID2 = '11111111-1111-1111-1111-111111111111';

const entry: EntryUpsert = {
  projectId: ID,
  taskId: null,
  startedAt: '2026-11-05T08:00:00Z',
  endedAt: null,
  source: 'desktop',
};

const block: BlockUpload = {
  entryId: ID,
  blockStart: '2026-11-05T08:10:00Z',
  trackedSeconds: 600,
  activeSeconds: 420,
  keyboardSeconds: 300,
  mouseSeconds: 360,
  idleSeconds: 0,
  apps: [{ kind: 'app', name: 'Figma', title: null, seconds: 400 }],
};

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;

describe('api schemas', () => {
  it('device info: a trimmed name of 1 to 120 characters and a known platform', () => {
    const good = { deviceName: 'PC', platform: 'windows' };
    expect(ok(deviceInfoSchema, good)).toBe(true);
    for (const platform of ['macos', 'chrome', 'edge']) expect(ok(deviceInfoSchema, { ...good, platform })).toBe(true);
    expect(ok(deviceInfoSchema, { ...good, platform: 'linux' })).toBe(false);
    expect(ok(deviceInfoSchema, { ...good, deviceName: '   ' })).toBe(false);
    expect(ok(deviceInfoSchema, { ...good, deviceName: 'x'.repeat(121) })).toBe(false);
    expect(ok(deviceInfoSchema, { ...good, deviceName: ` ${'x'.repeat(120)} ` })).toBe(true);
    expect(deviceInfoSchema.parse({ deviceName: '  PC  ', platform: 'edge' })).toEqual({ deviceName: 'PC', platform: 'edge' });
    expect(ok(deviceInfoSchema, { platform: 'windows' })).toBe(false);
  });

  it('device exchange: a Clerk session token and the device fields', () => {
    const good = { clerkToken: 'eyJhbGciOiJSUzI1NiJ9.e30.c2ln', deviceName: 'PC', platform: 'windows' };
    expect(ok(deviceExchangeSchema, good)).toBe(true);
    expect(deviceExchangeSchema.parse({ ...good, deviceName: '  PC  ' })).toEqual(good);
    expect(ok(deviceExchangeSchema, { ...good, clerkToken: '' })).toBe(false);
    expect(ok(deviceExchangeSchema, { ...good, clerkToken: 'x'.repeat(8192) })).toBe(true);
    expect(ok(deviceExchangeSchema, { ...good, clerkToken: 'x'.repeat(8193) })).toBe(false);
    expect(ok(deviceExchangeSchema, { ...good, platform: 'linux' })).toBe(false);
    expect(ok(deviceExchangeSchema, { ...good, deviceName: '   ' })).toBe(false);
    expect(ok(deviceExchangeSchema, { deviceName: 'PC', platform: 'windows' })).toBe(false);
    // the desktop's sign-in window is served from this origin; the server checks the token's azp against it
    expect(DEFAULT_DESKTOP_ORIGIN).toBe('quart-auth://app');
    expect([...DEVICE_EXCHANGE_ERRORS].sort()).toEqual(
      ['account_deactivated', 'account_incomplete', 'clerk_unavailable', 'company_suspended', 'seller_account', 'unauthorized', 'validation'].sort(),
    );
  });

  it('device code: the code and its verifier, 43 characters of base64url each', () => {
    const key = 'abcDEF012_-'.repeat(4).slice(0, 43);
    expect(ok(deviceCodeSchema, { code: key, verifier: key })).toBe(true);
    // nothing else is carried on
    expect(deviceCodeSchema.parse({ code: key, verifier: key, userId: ID })).toEqual({ code: key, verifier: key });
    for (const bad of ['', key.slice(1), `${key}x`, `${key}\n`, `${key.slice(1)}=`, `${key.slice(1)}+`, `${key.slice(1)}/`, `${key.slice(1)}é`, null, 43, [key]]) {
      expect(ok(deviceCodeSchema, { code: bad, verifier: key }), String(bad)).toBe(false);
      expect(ok(deviceCodeSchema, { code: key, verifier: bad }), String(bad)).toBe(false);
    }
    expect(ok(deviceCodeSchema, { code: key })).toBe(false);
    expect(ok(deviceCodeSchema, { verifier: key })).toBe(false);
  });

  it('the password sign-in is gone (Plan 3C Task 6): the desktop signs in through Clerk', () => {
    expect((shared as Record<string, unknown>).deviceLoginSchema).toBeUndefined();
    // the device exchange's body never carries a password on
    const withPassword = { clerkToken: 't', password: 'pw', deviceName: 'PC', platform: 'windows' };
    expect(deviceExchangeSchema.parse(withPassword)).toEqual({ clerkToken: 't', deviceName: 'PC', platform: 'windows' });
  });

  it('entry upsert', () => {
    expect(ok(entryUpsertSchema, entry)).toBe(true);
    expect(ok(entryUpsertSchema, { ...entry, taskId: ID2, endedAt: '2026-11-05T10:00:00+01:00' })).toBe(
      true,
    );
    expect(ok(entryUpsertSchema, { ...entry, startedAt: '2026-11-05T08:00:00' })).toBe(false); // no zone
    expect(ok(entryUpsertSchema, { ...entry, startedAt: 'yesterday' })).toBe(false);
    expect(ok(entryUpsertSchema, { ...entry, projectId: 'p1' })).toBe(false);
    expect(ok(entryUpsertSchema, { ...entry, source: 'phone' })).toBe(false);
    expect(ok(entryUpsertSchema, { ...entry, taskId: undefined })).toBe(false);
  });

  it('block upload: 10-minute UTC boundary', () => {
    expect(ok(blockUploadSchema, block)).toBe(true);
    // 09:10+01:00 is 08:10Z: still on a boundary
    expect(ok(blockUploadSchema, { ...block, blockStart: '2026-11-05T09:10:00+01:00' })).toBe(true);
    expect(ok(blockUploadSchema, { ...block, blockStart: '2026-11-05T08:15:00Z' })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, blockStart: '2026-11-05T08:10:30Z' })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, blockStart: '2026-11-05T08:10:00.001Z' })).toBe(false);
    // a +05:45 offset puts a "round" local time off the UTC boundary
    expect(ok(blockUploadSchema, { ...block, blockStart: '2026-11-05T14:00:00+05:45' })).toBe(false);
  });

  it('block upload: 0 ≤ seconds ≤ tracked ≤ 600', () => {
    expect(ok(blockUploadSchema, { ...block, trackedSeconds: 601 })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, trackedSeconds: 300, activeSeconds: 301 })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, trackedSeconds: 300, mouseSeconds: 301 })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, trackedSeconds: 300, keyboardSeconds: 301 })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, trackedSeconds: 300, idleSeconds: 301 })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, idleSeconds: -1 })).toBe(false);
    expect(ok(blockUploadSchema, { ...block, activeSeconds: 1.5 })).toBe(false);
    expect(
      ok(blockUploadSchema, {
        ...block,
        trackedSeconds: 0,
        activeSeconds: 0,
        keyboardSeconds: 0,
        mouseSeconds: 0,
        idleSeconds: 0,
      }),
    ).toBe(true);
  });

  it('block upload: apps', () => {
    const app = (over: object) => ({ ...block, apps: [{ kind: 'app', name: 'X', seconds: 1, ...over }] });
    expect(ok(blockUploadSchema, app({}))).toBe(true); // title optional
    expect(ok(blockUploadSchema, app({ title: 'Doc' }))).toBe(true);
    expect(ok(blockUploadSchema, app({ kind: 'domain', name: 'mail.google.com' }))).toBe(true);
    expect(ok(blockUploadSchema, app({ kind: 'file' }))).toBe(false);
    expect(ok(blockUploadSchema, app({ name: '  ' }))).toBe(false);
    expect(ok(blockUploadSchema, app({ seconds: 601 }))).toBe(false);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'app', name: `a${i}`, seconds: 1 }));
    expect(ok(blockUploadSchema, { ...block, apps: many(MAX_APPS_PER_BLOCK) })).toBe(true);
    expect(ok(blockUploadSchema, { ...block, apps: many(MAX_APPS_PER_BLOCK + 1) })).toBe(false);
  });

  it('block batch: at most 50, no duplicate block starts', () => {
    expect(MAX_BLOCKS_PER_UPLOAD).toBe(50);
    expect(MAX_APPS_PER_BLOCK).toBe(100);
    const at = (i: number) => ({ ...block, blockStart: new Date(Date.UTC(2026, 10, 5, 8) + i * 600_000).toISOString() });
    const batch = (n: number) => Array.from({ length: n }, (_, i) => at(i));
    expect(ok(blockBatchSchema, batch(50))).toBe(true);
    expect(ok(blockBatchSchema, batch(51))).toBe(false);
    expect(ok(blockBatchSchema, [])).toBe(true);
    // the same instant written two ways is still a duplicate
    expect(
      ok(blockBatchSchema, [block, { ...block, blockStart: '2026-11-05T09:10:00+01:00' }]),
    ).toBe(false);
    expect(ok(blocksUploadSchema, { blocks: batch(2) })).toBe(true);
    expect(ok(blocksUploadSchema, batch(2))).toBe(false);
  });

  it('heartbeat', () => {
    expect(ok(heartbeatSchema, { platform: 'chrome' })).toBe(true);
    expect(ok(heartbeatSchema, { platform: 'ios' })).toBe(false);
    expect(ok(heartbeatSchema, {})).toBe(false);
  });
});

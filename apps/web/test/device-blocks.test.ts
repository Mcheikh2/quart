import { describe, expect, it } from 'vitest';
import { blockBatchSchema } from '@quart/shared';
import { planBlocks } from '../scripts/device-blocks';

const ENTRY = '11111111-2222-4333-8444-555555555555';
const t = (s: string) => new Date(s);

describe('planBlocks', () => {
  it('aligns slots to 10-minute UTC boundaries and clips to the span', () => {
    const blocks = planBlocks({
      entryId: ENTRY,
      start: t('2026-11-08T09:04:00Z'),
      end: t('2026-11-08T09:34:00Z'),
    });
    expect(blocks.map((b) => b.blockStart)).toEqual([
      '2026-11-08T09:00:00.000Z',
      '2026-11-08T09:10:00.000Z',
      '2026-11-08T09:20:00.000Z',
      '2026-11-08T09:30:00.000Z',
    ]);
    expect(blocks.map((b) => b.trackedSeconds)).toEqual([360, 600, 600, 240]);
  });

  it('never plans a block after the end and always overlaps the span', () => {
    const end = t('2026-11-08T10:00:00Z');
    const blocks = planBlocks({ entryId: ENTRY, start: t('2026-11-08T09:20:00Z'), end });
    expect(blocks).toHaveLength(4);
    for (const b of blocks) expect(Date.parse(b.blockStart)).toBeLessThan(end.getTime());
  });

  it('keeps numbers plausible and passes the shared schema', () => {
    const blocks = planBlocks({
      entryId: ENTRY,
      start: t('2026-11-08T07:01:30Z'),
      end: t('2026-11-08T11:47:10Z'),
    });
    for (const b of blocks) {
      expect(b.activeSeconds).toBeLessThanOrEqual(b.trackedSeconds);
      expect(b.keyboardSeconds).toBeLessThanOrEqual(b.trackedSeconds);
      expect(b.mouseSeconds).toBeLessThanOrEqual(b.trackedSeconds);
      expect(b.idleSeconds).toBeLessThanOrEqual(b.trackedSeconds);
      expect(b.activeSeconds).toBeGreaterThan(0);
      expect(b.apps.map((a) => a.name)).toEqual(['Figma', 'Google Chrome', 'figma.com']);
      expect(b.apps.every((a) => a.seconds <= b.trackedSeconds)).toBe(true);
    }
    expect(blockBatchSchema.safeParse(blocks).success).toBe(true);
  });

  it('returns nothing for an empty span and splits long spans into batches', () => {
    const at = t('2026-11-08T09:00:00Z');
    expect(planBlocks({ entryId: ENTRY, start: at, end: at })).toEqual([]);
    const many = planBlocks({
      entryId: ENTRY,
      start: t('2026-11-08T00:00:00Z'),
      end: t('2026-11-08T10:00:00Z'),
    });
    expect(many).toHaveLength(60);
    expect(chunk(many, 50).map((c) => c.length)).toEqual([50, 10]);
  });
});

import { chunk } from '../scripts/device-blocks';

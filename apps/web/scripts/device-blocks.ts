/**
 * Pure helpers for the device simulator (and a model for the desktop app's uploader):
 * split a time span into 10-minute UTC-aligned activity blocks with plausible numbers.
 */
import { BLOCK_SECONDS, MAX_BLOCKS_PER_UPLOAD, type BlockUpload } from '@quart/shared';

const BLOCK_MS = BLOCK_SECONDS * 1000;

export interface PlanInput {
  entryId: string;
  start: Date;
  /** Blocks start before this instant; pass "now" (or the stop time) so none lands in the future. */
  end: Date;
}

/** Deterministic 0..1 value for a slot, so runs are repeatable and tests stable. */
function noise(slot: number, salt: number): number {
  const x = Math.sin(slot * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export function planBlocks({ entryId, start, end }: PlanInput): BlockUpload[] {
  const blocks: BlockUpload[] = [];
  if (end.getTime() <= start.getTime()) return blocks;
  const first = Math.floor(start.getTime() / BLOCK_MS) * BLOCK_MS;
  for (let slotStart = first; slotStart < end.getTime(); slotStart += BLOCK_MS) {
    const from = Math.max(slotStart, start.getTime());
    const to = Math.min(slotStart + BLOCK_MS, end.getTime());
    const tracked = Math.floor((to - from) / 1000);
    if (tracked <= 0) continue;
    const slot = slotStart / BLOCK_MS;
    const share = (salt: number, lo: number, hi: number) =>
      Math.min(tracked, Math.max(1, Math.round(tracked * (lo + (hi - lo) * noise(slot, salt)))));
    const active = share(1, 0.6, 0.9);
    const keyboard = Math.min(active, share(2, 0.25, 0.5));
    const mouse = Math.min(active, share(3, 0.4, 0.7));
    const idle = Math.min(tracked - active, share(4, 0.05, 0.2));
    const figma = share(5, 0.45, 0.65);
    blocks.push({
      entryId,
      blockStart: new Date(slotStart).toISOString(),
      trackedSeconds: tracked,
      activeSeconds: active,
      keyboardSeconds: keyboard,
      mouseSeconds: mouse,
      idleSeconds: idle,
      apps: [
        { kind: 'app', name: 'Figma', seconds: figma },
        { kind: 'app', name: 'Google Chrome', seconds: Math.max(1, tracked - figma) },
        { kind: 'domain', name: 'figma.com', seconds: Math.max(1, Math.floor(figma / 2)) },
      ],
    });
  }
  return blocks;
}

export function chunk<T>(items: T[], size = MAX_BLOCKS_PER_UPLOAD): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

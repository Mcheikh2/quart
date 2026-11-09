/**
 * The demo seed's screenshot images. They are a drawn placeholder (a light app window, no real
 * screen), written for every seeded screenshot when STORAGE_DRIVER is local, so the desktop app's
 * last capture and the dashboard have a real image behind each demo screenshot. Other drivers
 * are left alone: the demo is a local tool.
 *
 * The two WebP files (1280 x 800 lossless, and a 320 x 200 thumbnail) were rendered once with
 * sharp from flat shapes in the Graduation colours.
 */
import { MAX_SCREENSHOT_BYTES, MAX_THUMB_BYTES } from '@quart/shared';
import { createLocalStore, writeLocalObject } from '../src/server/storage/local-store';
import { KEY_PATTERN } from '../src/server/storage/object-store';
import type { DemoObjects } from './demo';

const FULL_WEBP_BASE64 =
  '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' +
  '+I//+I//+I//XiEx';

const THUMB_WEBP_BASE64 =
  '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';

const FULL = Buffer.from(FULL_WEBP_BASE64, 'base64');
const THUMB = Buffer.from(THUMB_WEBP_BASE64, 'base64');

const streamOf = (bytes: Buffer) => new Blob([new Uint8Array(bytes)]).stream();

/**
 * Writes the placeholder image and thumbnail under each new screenshot's keys, and deletes the
 * replaced demo's images, with local storage only. Keys an older seed wrote outside the storage
 * key pattern never had files, so they are skipped.
 */
export async function storeDemoImages(
  objects: DemoObjects,
): Promise<{ stored: boolean; written: number; removed: number }> {
  if ((process.env.STORAGE_DRIVER ?? 'local') !== 'local') {
    return { stored: false, written: 0, removed: 0 };
  }
  const store = createLocalStore();
  let removed = 0;
  for (const key of objects.remove) {
    if (!KEY_PATTERN.test(key)) continue;
    await store.delete(key);
    removed += 1;
  }
  for (const { key, thumbKey } of objects.write) {
    await writeLocalObject(key, streamOf(FULL), MAX_SCREENSHOT_BYTES);
    await writeLocalObject(thumbKey, streamOf(THUMB), MAX_THUMB_BYTES);
  }
  return { stored: true, written: objects.write.length, removed };
}

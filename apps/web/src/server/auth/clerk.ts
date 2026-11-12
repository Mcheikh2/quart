/**
 * The Clerk seam (spec §8). Every call Quart makes to Clerk goes through `getClerk()`:
 *
 * - in tests, the fake a test installed with `setClerkForTests(createFakeClerk())`;
 * - in fake mode (`QUART_FAKE_CLERK=1`, development only), the shared fake (`fakeModeClerk`);
 * - otherwise the real Clerk (`clerk-live.ts`).
 *
 * `clerkMode()` is asked first, so production refuses fake mode and missing keys here too. The
 * test suite never reaches the real Clerk: without a fake installed, `getClerk()` throws there.
 */
import { clerkMode } from '@/server/env';
import { fakeModeClerk } from './clerk-fake';
import { liveClerk } from './clerk-live';
import type { ClerkSeam } from './clerk-types';

export type { ClerkEvent, ClerkSeam, ClerkUserInfo, SignupDraft } from './clerk-types';

let forTests: ClerkSeam | null = null;
let live: ClerkSeam | undefined;

/** Installs `seam` (a fake) for the tests that follow; `null` takes it away again. */
export function setClerkForTests(seam: ClerkSeam | null): void {
  forTests = seam;
}

export function getClerk(): ClerkSeam {
  if (forTests) return forTests;
  const mode = clerkMode();
  // clerkMode() refuses fake mode in production already; this test is inlined by the build
  if (mode === 'fake' && process.env.NODE_ENV !== 'production') return fakeModeClerk();
  if (mode === 'fake') throw new Error('QUART_FAKE_CLERK=1: production refuses the fake Clerk');
  if (process.env.VITEST) {
    throw new Error('The test suite never calls Clerk: install a fake with setClerkForTests(createFakeClerk())');
  }
  live ??= liveClerk();
  return live;
}

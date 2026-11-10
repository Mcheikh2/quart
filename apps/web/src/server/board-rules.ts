/*
 * The Today board's statuses and thresholds, as data. No I/O and no imports, so the browser can
 * use them too: the Today filters (app/(app)/today/TodayFilter.tsx) count and summarise the rows
 * on the page through today/view.ts, which takes its values from here, never from board.ts (it
 * opens the database). board.ts re-exports everything, so server code imports from either.
 * test/shell.test.tsx walks every client module and fails if it reaches the database.
 */

export type BoardStatus = 'working' | 'stopped' | 'late' | 'not_started' | 'off';
/** Also the order of rows within a team. */
export const BOARD_STATUSES: readonly BoardStatus[] = [
  'working',
  'stopped',
  'late',
  'not_started',
  'off',
];

export const LOW_ACTIVITY_THRESHOLD = 0.6;
export const LOW_ACTIVITY_WINDOW_MINUTES = 120;

export type IsoWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * A recurring shift. Minutes are counted from local midnight (0-1439).
 * `endMinute <= startMinute` means the shift crosses midnight.
 * `weekdays` refers to the day the shift starts on.
 */
export interface Schedule {
  weekdays: IsoWeekday[];
  startMinute: number;
  endMinute: number;
}

export const SHIFT_GRACE_MINUTES = 120;

/** Member schedule wins, then the first team schedule, then the company's. */
export function resolveSchedule(layers: {
  member?: Schedule | null;
  teams?: Schedule[];
  company?: Schedule | null;
}): Schedule | null {
  return layers.member ?? layers.teams?.[0] ?? layers.company ?? null;
}

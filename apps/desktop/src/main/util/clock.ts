/** The time source of the main process; tests pass a fake one. */
export interface Clock {
  now(): Date
}

export const systemClock: Clock = { now: () => new Date() }

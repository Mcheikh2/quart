/** The controls Tab can reach inside a container. */
export const TABBABLE =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), ' +
  'textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * Where Tab should go instead of leaving a modal: the first control after the last one, the last
 * before the first, and an end when focus is on none of them. `null`: let the browser move it.
 */
export function wrapFocus<T>(items: readonly T[], active: T, back: boolean): T | null {
  const first = items[0];
  const last = items[items.length - 1];
  if (first === undefined || last === undefined) return null;
  if (!items.includes(active)) return back ? last : first;
  if (back && active === first) return last;
  if (!back && active === last) return first;
  return null;
}

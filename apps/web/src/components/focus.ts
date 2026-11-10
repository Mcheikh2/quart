/** The controls that may take focus inside a container; `tabStops` keeps the ones Tab reaches. */
export const TABBABLE =
  'a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';

const isRadio = (el: Element): el is HTMLInputElement =>
  el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'radio';

/** On the page and visible: not `hidden`, `display: none` or `visibility: hidden`. */
function isRendered(el: Element): boolean {
  if (el.closest('[hidden]')) return false;
  if (getComputedStyle(el).visibility === 'hidden') return false;
  // checkVisibility() knows the layout (display: none on an ancestor...); where it is missing
  // (tests), the checks above stand
  const check = (el as Element & { checkVisibility?: (o?: { visibilityProperty?: boolean }) => boolean })
    .checkVisibility;
  return typeof check === 'function' ? check.call(el, { visibilityProperty: true }) : true;
}

/** Tab can land on it: enabled (a disabled fieldset disables its controls), not `tabindex=-1`,
 *  outside `inert`, rendered and visible. */
export function isUsableStop(el: Element): boolean {
  return (
    !el.matches(':disabled') &&
    (el as HTMLElement).tabIndex >= 0 &&
    !el.closest('[inert]') &&
    isRendered(el)
  );
}

/**
 * The elements Tab actually stops on, in order, as the browser picks them: usable ones only
 * (`isUsableStop`), and one stop per radio group (its checked radio, else its first usable one).
 */
export function tabStops<T extends Element>(candidates: readonly T[]): T[] {
  const usable = candidates.filter(isUsableStop);
  // the stop of each radio group, by form then name
  const groups = new Map<HTMLFormElement | null, Map<string, HTMLInputElement>>();
  for (const el of usable) {
    if (!isRadio(el) || !el.name) continue;
    const byName = groups.get(el.form) ?? new Map<string, HTMLInputElement>();
    groups.set(el.form, byName);
    const current = byName.get(el.name);
    if (!current || (!current.checked && el.checked)) byName.set(el.name, el);
  }
  return usable.filter((el) => !isRadio(el) || !el.name || groups.get(el.form)?.get(el.name) === el);
}

/**
 * The stop that stands for `active`: itself if it is a stop; for a radio, its group's stop (the
 * browser lands on a group's last radio when Shift+Tab enters a group with nothing checked);
 * else `null`.
 */
export function stopFor<T extends Element>(stops: readonly T[], active: Element | null): T | null {
  if (!active) return null;
  const self = stops.find((s) => s === active);
  if (self) return self;
  if (!isRadio(active) || !active.name) return null;
  return stops.find((s) => isRadio(s) && s.name === active.name && s.form === active.form) ?? null;
}

/**
 * Where Tab should go instead of leaving a modal: the first stop after the last one, the last
 * before the first, and an end when focus is on none of them. `null`: let the browser move it.
 * Pass `stopFor(stops, active) ?? active` as `active`, so a radio counts as its group's stop.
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

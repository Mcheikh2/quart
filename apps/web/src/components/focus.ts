/** The controls that may take focus inside a container; `tabStops` keeps the ones Tab reaches. */
export const TABBABLE =
  'a[href], button, input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])';

const isRadio = (el: Element): el is HTMLInputElement =>
  el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'radio';

/** On the page: not hidden by the `hidden` attribute, `display: none` and the like. */
function isRendered(el: Element): boolean {
  if (el.closest('[hidden]')) return false;
  // checkVisibility() knows the layout; where it is missing (tests), the attribute check stands
  const check = (el as Element & { checkVisibility?: () => boolean }).checkVisibility;
  return typeof check === 'function' ? check.call(el) : true;
}

/**
 * The elements Tab actually stops on, in order, as the browser picks them: enabled (a disabled
 * fieldset disables its controls), rendered, outside `inert`, and one stop per radio group (its
 * checked radio, else its first usable one).
 */
export function tabStops<T extends Element>(candidates: readonly T[]): T[] {
  const usable = candidates.filter(
    (el) => !el.matches(':disabled') && !el.closest('[inert]') && isRendered(el),
  );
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
 * Where Tab should go instead of leaving a modal: the first stop after the last one, the last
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

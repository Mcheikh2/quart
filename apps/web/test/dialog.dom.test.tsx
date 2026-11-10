// @vitest-environment jsdom
/**
 * The overlay components' behaviour in a DOM (jsdom): the dialog's tab stops and focus, its
 * backdrop, and the toast's live region. jsdom has `<dialog>` but not `showModal()`/`close()`
 * (the modal layer is the browser's), so those two are stubbed to keep `open` and the `close`
 * event honest: as in browsers, `close` arrives later, as its own task.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Dialog, Toast } from '@/components';
import { TABBABLE, stopFor, tabStops, wrapFocus } from '@/components/focus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
    close(this: HTMLDialogElement) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      setTimeout(() => this.dispatchEvent(new Event('close')), 0);
    },
  });
});

let root: Root | null = null;

function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

function rerender(node: ReactNode) {
  act(() => root!.render(node));
}

function unmount() {
  act(() => root?.unmount());
  root = null;
}

afterEach(() => {
  unmount();
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const byId = (id: string) => document.getElementById(id)!;

/** Presses Tab (or Shift+Tab) where the focus is; returns whether the component took it over. */
function tab(shift = false): boolean {
  const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event.defaultPrevented;
}

/**
 * What the browser does with a Tab the dialog leaves alone: the next or previous stop in document
 * order, entering a radio group on its checked radio, else on its first radio going forward and
 * its last going back. Leaving the dialog shows up as focus on <body>.
 */
function browserTab(back: boolean) {
  const dialog = document.querySelector('dialog')!;
  const all = [...dialog.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => !el.matches(':disabled') && el.tabIndex >= 0,
  );
  const radioName = (el: HTMLElement) => (el instanceof HTMLInputElement && el.type === 'radio' ? el.name : '');
  const units: HTMLElement[][] = [];
  for (const el of all) {
    const group = radioName(el) ? units.find((u) => radioName(u[0]!) === radioName(el)) : undefined;
    if (group) group.push(el);
    else units.push([el]);
  }
  const at = units.findIndex((u) => u.includes(document.activeElement as HTMLElement));
  const next = units[at + (back ? -1 : 1)];
  if (!next) {
    (document.activeElement as HTMLElement).blur();
    return;
  }
  const checked = next.find((el) => (el as HTMLInputElement).checked);
  (checked ?? (back ? next[next.length - 1]! : next[0]!)).focus();
}

/** Presses Tab (or Shift+Tab) as a person would: the dialog's handler, else the browser's move. */
function press(back = false): string {
  if (!tab(back)) browserTab(back);
  const a = document.activeElement as HTMLElement;
  return a === document.body ? 'left the dialog' : a.id || a.getAttribute('aria-label') || a.tagName;
}

/** 7 / 14 / 30 days, 14 checked: the first thing in the body, as Task 12's "Prolonger l'essai". */
const DAYS = (
  <fieldset>
    <legend>Durée</legend>
    <input type="radio" name="days" value="7" id="d7" />
    <input type="radio" name="days" value="14" id="d14" defaultChecked />
    <input type="radio" name="days" value="30" id="d30" />
  </fieldset>
);

/** Monthly / yearly with nothing checked yet, as Task 12's "Plan et sièges" for a trial. */
const PLAN = (
  <fieldset>
    <legend>Formule</legend>
    <input type="radio" name="plan" value="m" id="pm" />
    <input type="radio" name="plan" value="y" id="py" />
  </fieldset>
);

describe('tabStops', () => {
  it('keeps one stop per radio group and skips what Tab cannot reach', () => {
    document.body.innerHTML = `
      <div id="box">
        <button id="minusButton" tabindex="-1">roving, inactive</button>
        <input id="minusInput" tabindex="-1">
        <button id="invisible" style="visibility: hidden">x</button>
        <div style="visibility: hidden">
          <button id="inInvisible">x</button>
          <button id="shownAgain" style="visibility: visible">x</button>
        </div>
        <fieldset>
          <input type="radio" name="days" value="7" id="d7">
          <input type="radio" name="days" value="14" id="d14" checked>
          <input type="radio" name="days" value="30" id="d30">
        </fieldset>
        <input type="radio" name="plan" value="m" id="pm" disabled>
        <input type="radio" name="plan" value="y" id="py">
        <input type="radio" name="plan" value="z" id="pz">
        <button id="hidden" hidden>h</button>
        <div hidden><button id="inHidden">x</button></div>
        <button id="off" disabled>d</button>
        <fieldset disabled><button id="inDisabledSet">x</button></fieldset>
        <div inert><button id="inInert">x</button></div>
        <input type="hidden" name="t">
        <a id="noHref">no href</a>
        <span tabindex="-1" id="minus">x</span>
        <span tabindex="0" id="zero">x</span>
        <button id="ok">Annuler</button>
        <button id="close" aria-label="Fermer">x</button>
      </div>`;
    const stops = tabStops([...byId('box').querySelectorAll<HTMLElement>(TABBABLE)]);
    // tabindex=-1 and visibility: hidden are out (a visible child of a hidden parent is in); a
    // group's stop is its checked radio, else its first usable one
    expect(stops.map((e) => e.id)).toEqual(['shownAgain', 'd14', 'py', 'zero', 'ok', 'close']);
    // Shift+Tab from the first stop wraps to the last, and back
    expect(wrapFocus(stops, byId('shownAgain'), true)).toBe(byId('close'));
    expect(wrapFocus(stops, byId('close'), false)).toBe(byId('shownAgain'));
  });

  it('stopFor maps a radio to its group’s stop, and what is not a stop to nothing', () => {
    document.body.innerHTML = `
      <div id="box">
        <input type="radio" name="plan" value="m" id="pm">
        <input type="radio" name="plan" value="y" id="py">
        <form><input type="radio" name="plan" value="other" id="otherForm"></form>
        <button id="ok">Annuler</button>
        <span id="text">x</span>
      </div>`;
    const stops = tabStops([...byId('box').querySelectorAll<HTMLElement>(TABBABLE)]);
    expect(stopFor(stops, byId('py'))).toBe(byId('pm'));
    expect(stopFor(stops, byId('pm'))).toBe(byId('pm'));
    // same name, another form: another group
    expect(stopFor(stops, byId('otherForm'))).toBe(byId('otherForm'));
    expect(stopFor(stops, byId('ok'))).toBe(byId('ok'));
    expect(stopFor(stops, byId('text'))).toBeNull();
    expect(stopFor(stops, null)).toBeNull();
  });
});

describe('Dialog', () => {
  it('opens on its first tab stop, the checked radio of a group that comes first', () => {
    mount(
      <Dialog open title="Prolonger l’essai" onClose={() => {}}>
        {DAYS}
        <footer>
          <button type="button">Prolonger</button>
        </footer>
      </Dialog>,
    );
    expect(document.querySelector('dialog')!.open).toBe(true);
    expect(document.activeElement).toBe(byId('d14'));
  });

  it('opens on [data-autofocus] when there is one, also for content rendered on the client', () => {
    mount(
      <Dialog open title="Suspendre Carthage Studio ?" onClose={() => {}}>
        <footer>
          <button type="button" id="danger">
            Suspendre
          </button>
          <button type="button" id="safe" data-autofocus>
            Annuler
          </button>
        </footer>
      </Dialog>,
    );
    expect(document.activeElement).toBe(byId('safe'));
  });

  it('ignores a [data-autofocus] that is not a stop (disabled, hidden) and opens on the first stop', () => {
    for (const marked of [
      <button key="d" type="button" id="marked" data-autofocus disabled>
        Indisponible
      </button>,
      <button key="h" type="button" id="marked" data-autofocus hidden>
        Caché
      </button>,
    ]) {
      mount(
        <Dialog open title="Suspendre ?" onClose={() => {}}>
          <button type="button" id="first">
            Annuler
          </button>
          {marked}
        </Dialog>,
      );
      expect(document.activeElement).toBe(byId('first'));
      unmount();
      document.body.innerHTML = '';
    }
  });

  it('keeps Tab and Shift+Tab inside, with a radio group first', () => {
    mount(
      <Dialog open title="Prolonger l’essai" onClose={() => {}}>
        {DAYS}
        <footer>
          <button type="button" id="go">
            Prolonger
          </button>
        </footer>
      </Dialog>,
    );
    const close = document.querySelector<HTMLElement>('dialog button[aria-label]')!;
    expect(document.activeElement).toBe(byId('d14'));
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(close);
    expect(tab(false)).toBe(true);
    expect(document.activeElement).toBe(byId('d14'));
    // between stops the browser moves focus itself
    byId('go').focus();
    expect(tab(false)).toBe(false);
  });

  it('closes on a click on the backdrop, but not after a drag that started inside', () => {
    const onClose = vi.fn();
    mount(
      <Dialog open title="Formule et sièges" onClose={onClose}>
        <p id="text">Sièges : 10</p>
      </Dialog>,
    );
    const dialog = document.querySelector('dialog')!;
    const down = (target: Element) => target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    const click = (target: Element) => target.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    // pressed in the text, released over the backdrop: the click lands on the <dialog> itself
    down(byId('text'));
    click(dialog);
    expect(onClose).not.toHaveBeenCalled();

    // a click inside
    down(byId('text'));
    click(byId('text'));
    expect(onClose).not.toHaveBeenCalled();

    // pressed and released on the backdrop
    down(dialog);
    click(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gives the focus back to what opened it when it closes', () => {
    document.body.innerHTML = '<button id="opener">Suspendre l’entreprise</button>';
    byId('opener').focus();
    const view = (open: boolean) => (
      <Dialog open={open} title="Suspendre ?" onClose={() => {}}>
        <button type="button">Annuler</button>
      </Dialog>
    );
    mount(view(true));
    expect(document.activeElement).not.toBe(byId('opener'));
    rerender(view(false));
    expect(document.querySelector('dialog')!.open).toBe(false);
    expect(document.activeElement).toBe(byId('opener'));
  });

  it('gives the focus back to what opened it when it is unmounted while open', () => {
    document.body.innerHTML = '<button id="opener">Suspendre l’entreprise</button>';
    byId('opener').focus();
    mount(
      <Dialog open title="Suspendre ?" onClose={() => {}}>
        <button type="button">Annuler</button>
      </Dialog>,
    );
    expect(document.activeElement).not.toBe(byId('opener'));
    unmount();
    expect(document.activeElement).toBe(byId('opener'));
  });

  it('stays open when mounted open under StrictMode (its effect runs, cleans up and runs again)', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    mount(
      <StrictMode>
        <Dialog open title="Suspendre ?" onClose={onClose}>
          <button type="button">Annuler</button>
        </Dialog>
      </StrictMode>,
    );
    // the close event queued by the first cleanup arrives after the dialog reopened
    act(() => {
      vi.runAllTimers();
    });
    expect(document.querySelector('dialog')!.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('still tells its owner when the user closes it (Escape)', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    mount(
      <Dialog open title="Suspendre ?" onClose={onClose}>
        <button type="button">Annuler</button>
      </Dialog>,
    );
    // what Escape does: the browser closes the dialog, then fires close
    act(() => {
      document.querySelector('dialog')!.close();
      vi.runAllTimers();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('Dialog focus order with a radio group that has nothing checked', () => {
  it('a group in the middle: Tab and Shift+Tab visit every stop in order, from either end of the group', () => {
    mount(
      <Dialog open title="Formule et sièges" onClose={() => {}}>
        <button type="button" id="seats">
          Sièges
        </button>
        {PLAN}
        <footer>
          <button type="button" id="ok">
            Enregistrer
          </button>
        </footer>
      </Dialog>,
    );
    expect(document.activeElement).toBe(byId('seats'));
    expect([press(), press(), press(), press()]).toEqual(['pm', 'ok', 'Close', 'seats']);
    // back from "Enregistrer": the browser enters the group on its last radio
    byId('ok').focus();
    expect([press(true), press(true), press(true), press(true)]).toEqual(['py', 'seats', 'Close', 'ok']);
    // and forward again from that last radio
    byId('py').focus();
    expect(press()).toBe('ok');
  });

  it('a group first: Shift+Tab from its last radio wraps to Close, Tab goes on to the next stop', () => {
    mount(
      <Dialog open title="Formule" onClose={() => {}}>
        {PLAN}
        <footer>
          <button type="button" id="ok">
            Enregistrer
          </button>
        </footer>
      </Dialog>,
    );
    expect(document.activeElement).toBe(byId('pm'));
    expect([press(), press(), press()]).toEqual(['ok', 'Close', 'pm']);
    byId('ok').focus();
    expect([press(true), press(true), press(true)]).toEqual(['py', 'Close', 'ok']);
    byId('py').focus();
    expect(press()).toBe('ok');
  });
});

describe('Toast', () => {
  it('fills its live region after it is mounted, without the buttons, then closes after 8 s', () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    mount(
      <Toast
        message="Entreprise suspendue."
        action={{ label: 'Annuler', onClick: () => {} }}
        onClose={onClose}
      />,
    );
    const status = document.querySelector('[role="status"]')!;
    expect(status.textContent).toBe('');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(status.textContent).toBe('Entreprise suspendue.');
    expect(status.querySelector('button')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(8000);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

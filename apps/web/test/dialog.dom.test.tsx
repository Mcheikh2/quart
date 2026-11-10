// @vitest-environment jsdom
/**
 * The overlay components' behaviour in a DOM (jsdom): the dialog's tab stops and focus, its
 * backdrop, and the toast's live region. jsdom has `<dialog>` but not `showModal()`/`close()`
 * (the modal layer is the browser's), so those two are stubbed to keep `open` and the `close`
 * event honest.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Dialog, Toast } from '@/components';
import { TABBABLE, tabStops, wrapFocus } from '@/components/focus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
    close(this: HTMLDialogElement) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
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

/** 7 / 14 / 30 days, 14 checked: the first thing in the body, as Task 12's "Prolonger l'essai". */
const DAYS = (
  <fieldset>
    <legend>Durée</legend>
    <input type="radio" name="days" value="7" id="d7" />
    <input type="radio" name="days" value="14" id="d14" defaultChecked />
    <input type="radio" name="days" value="30" id="d30" />
  </fieldset>
);

describe('tabStops', () => {
  it('keeps one stop per radio group and skips what Tab cannot reach', () => {
    document.body.innerHTML = `
      <div id="box">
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
    // the checked radio of a group; the first usable one of a group with none checked
    expect(stops.map((e) => e.id)).toEqual(['d14', 'py', 'zero', 'ok', 'close']);
    // Shift+Tab from the first stop (the checked radio) wraps to the last, and back
    expect(wrapFocus(stops, byId('d14'), true)).toBe(byId('close'));
    expect(wrapFocus(stops, byId('close'), false)).toBe(byId('d14'));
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
    const press = (target: Element) => target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    const release = (target: Element) => target.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    // pressed in the text, released over the backdrop: the click lands on the <dialog> itself
    press(byId('text'));
    release(dialog);
    expect(onClose).not.toHaveBeenCalled();

    // a click inside
    press(byId('text'));
    release(byId('text'));
    expect(onClose).not.toHaveBeenCalled();

    // pressed and released on the backdrop
    press(dialog);
    release(dialog);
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

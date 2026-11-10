// @vitest-environment jsdom
/**
 * The kit Table's sideways scroller, in a DOM (jsdom): a named region and a tab stop only while
 * it overflows, so a keyboard can scroll it then, and a wide screen has no stop that does nothing.
 * jsdom lays nothing out, so the widths are stubbed and ResizeObserver is a stand-in we drive.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Table } from '@/components/Table';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The widths every element reports; tests change them, then fire the observers. */
const size = { scroll: 0, client: 0 };
const observers = new Set<FakeResizeObserver>();

class FakeResizeObserver {
  targets = new Set<Element>();
  constructor(private readonly cb: ResizeObserverCallback) {}
  observe(el: Element) {
    this.targets.add(el);
    observers.add(this);
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  disconnect() {
    this.targets.clear();
    observers.delete(this);
  }
  fire() {
    this.cb([], this as unknown as ResizeObserver);
  }
}

const saved = {
  scroll: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth'),
  client: Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth'),
  ro: globalThis.ResizeObserver,
};

let root: Root | null = null;

function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

function resize(scroll: number, client: number) {
  size.scroll = scroll;
  size.client = client;
  act(() => {
    for (const o of observers) o.fire();
  });
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => size.scroll });
  Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => size.client });
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  observers.clear();
  // put back what jsdom had (HTMLElement had no scrollWidth of its own: it came from Element)
  if (saved.scroll) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', saved.scroll);
  else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
  if (saved.client) Object.defineProperty(Element.prototype, 'clientWidth', saved.client);
  globalThis.ResizeObserver = saved.ro;
});

const people = (
  <Table
    label="Personnes"
    head={
      <Table.Row>
        <Table.Cell header="col">Personne</Table.Cell>
      </Table.Row>
    }
  >
    <Table.Row>
      <Table.Cell header="row">Sara Mansour</Table.Cell>
    </Table.Row>
  </Table>
);

const scroller = () => document.querySelector('caption')!.closest('table')!.parentElement as HTMLElement;

describe('the Table scroller', () => {
  it('is a named region and a tab stop while it overflows, named once, by its caption', () => {
    size.scroll = 900;
    size.client = 356;
    mount(people);
    const el = scroller();
    const caption = document.querySelector('caption')!;
    expect(el.getAttribute('role')).toBe('region');
    expect(el.tabIndex).toBe(0);
    expect(el.getAttribute('tabindex')).toBe('0');
    // one name, said once: the region points at the caption instead of repeating it
    expect(caption.id).not.toBe('');
    expect(el.getAttribute('aria-labelledby')).toBe(caption.id);
    expect(el.hasAttribute('aria-label')).toBe(false);
    expect(caption.textContent).toBe('Personnes');
  });

  it('is neither a region nor a tab stop when everything fits, and keeps its caption', () => {
    size.scroll = 1032;
    size.client = 1032;
    mount(people);
    const el = scroller();
    expect(el.hasAttribute('role')).toBe(false);
    expect(el.hasAttribute('tabindex')).toBe(false);
    expect(el.hasAttribute('aria-labelledby')).toBe(false);
    expect(document.querySelector('caption')!.textContent).toBe('Personnes');
  });

  it('follows the window: it becomes a stop when it starts to overflow, and stops being one after', () => {
    size.scroll = 1032;
    size.client = 1032;
    mount(people);
    expect(scroller().hasAttribute('tabindex')).toBe(false);

    resize(900, 356);
    expect(scroller().getAttribute('role')).toBe('region');
    expect(scroller().getAttribute('tabindex')).toBe('0');

    resize(1032, 1032);
    expect(scroller().hasAttribute('role')).toBe(false);
    expect(scroller().hasAttribute('tabindex')).toBe(false);
  });

  it('checks again when its rows change', async () => {
    size.scroll = 600;
    size.client = 600;
    function Rows({ n }: { n: number }) {
      return (
        <Table label="Projets">
          {Array.from({ length: n }, (_, i) => (
            <Table.Row key={i}>
              <Table.Cell>Projet {i}</Table.Cell>
            </Table.Row>
          ))}
        </Table>
      );
    }
    mount(<Rows n={1} />);
    expect(scroller().hasAttribute('tabindex')).toBe(false);
    // a longer name widens the table without the window changing
    size.scroll = 800;
    await act(async () => {
      root!.render(<Rows n={2} />);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(scroller().getAttribute('tabindex')).toBe('0');
  });
});

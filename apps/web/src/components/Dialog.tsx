'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { t } from '@quart/shared';
import { useDocumentLocale } from '@/app/document-locale';
import { TABBABLE, tabStops, wrapFocus } from './focus';
import { Icon } from './Icon';
import s from './Dialog.module.css';

export interface DialogProps {
  open: boolean;
  title: string;
  /** The body. Paragraphs come out in steel; put the buttons in a `<footer>` (right-aligned). */
  children: ReactNode;
  /** Called by Escape, the close button and a click on the backdrop. */
  onClose(): void;
}

/** The dialog's tab stops, close button included, in order. */
const stopsOf = (dialog: HTMLDialogElement) => tabStops([...dialog.querySelectorAll<HTMLElement>(TABBABLE)]);

/** Where focus starts: the element marked `data-autofocus` (or `autofocus`), else the first stop. */
const firstFocus = (dialog: HTMLDialogElement) =>
  dialog.querySelector<HTMLElement>('[data-autofocus], [autofocus]') ?? stopsOf(dialog)[0];

/**
 * A modal confirmation on a native `<dialog>` opened with `showModal()`: the page behind is
 * inert, Tab cycles through the dialog's stops (one per radio group), Escape closes it, and focus
 * returns to what opened it, also when the dialog is unmounted while open.
 *
 * Focus starts on the body's first stop. In a destructive confirmation, mark the safe choice
 * `data-autofocus` (React's `autoFocus` only reaches server-rendered markup).
 */
export function Dialog({ open, title, children, onClose }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  /** The press started on the backdrop: only then does a click there close the dialog. */
  const pressedBackdrop = useRef(false);
  /** The dialog is being closed by its owner (open turned false, or unmount), not by the user. */
  const ownerClosing = useRef(false);
  const titleId = useId();
  const locale = useDocumentLocale();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    const active = document.activeElement;
    const opener = active instanceof HTMLElement && active !== document.body ? active : null;
    ownerClosing.current = false;
    if (!dialog.open) dialog.showModal();
    firstFocus(dialog)?.focus();
    return () => {
      ownerClosing.current = true;
      if (dialog.open) dialog.close();
      // the browser gives focus back when it closes an attached dialog; after an unmount, or
      // where it doesn't, focus is on the page itself or left in the dialog: hand it back
      const now = document.activeElement;
      const lost = !now || now === document.body || dialog.contains(now);
      if (lost && opener?.isConnected) opener.focus();
    };
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={s.dialog}
      aria-labelledby={titleId}
      // Escape closes the dialog natively: tell the owner, unless the owner is the one closing it
      onClose={() => {
        if (open && !ownerClosing.current) onClose();
      }}
      // a click on the backdrop lands on the <dialog> itself; so does a drag that started inside
      // and ended outside, which must not close it
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const backdrop = pressedBackdrop.current && e.target === e.currentTarget;
        pressedBackdrop.current = false;
        if (backdrop) onClose();
      }}
      // Tab cycles through the dialog's stops instead of leaving for the browser's toolbar
      onKeyDown={(e) => {
        if (e.key !== 'Tab') return;
        const target = wrapFocus<Element | null>(stopsOf(e.currentTarget), document.activeElement, e.shiftKey);
        if (target instanceof HTMLElement) {
          e.preventDefault();
          target.focus();
        }
      }}
    >
      <div className={s.panel}>
        <h2 id={titleId} className={s.title}>
          {title}
        </h2>
        <div className={s.body}>{children}</div>
        <button type="button" className={s.close} aria-label={t(locale, 'ui.close')} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
    </dialog>
  );
}

'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { t } from '@quart/shared';
import { useDocumentLocale } from '@/app/document-locale';
import { TABBABLE, wrapFocus } from './focus';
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

/**
 * A modal confirmation on a native `<dialog>` opened with `showModal()`: the page behind is
 * inert, Tab cycles inside, Escape closes it and focus returns to what opened it. Focus starts
 * on the first control of the body: give the safe choice `autoFocus` in a destructive one.
 */
export function Dialog({ open, title, children, onClose }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const locale = useDocumentLocale();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={s.dialog}
      aria-labelledby={titleId}
      // Escape closes the dialog natively; tell the owner, unless it was the owner closing it.
      onClose={() => {
        if (open) onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      // Tab cycles through the dialog's controls instead of leaving for the browser's toolbar.
      onKeyDown={(e) => {
        if (e.key !== 'Tab') return;
        const items = [...e.currentTarget.querySelectorAll<HTMLElement>(TABBABLE)];
        const target = wrapFocus<Element | null>(items, document.activeElement, e.shiftKey);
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

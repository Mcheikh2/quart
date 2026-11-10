'use client';

import { useEffect, useEffectEvent, useState } from 'react';
import { t } from '@quart/shared';
import { useDocumentLocale } from '@/app/document-locale';
import { Icon } from './Icon';
import s from './Toast.module.css';

/** How long a toast stays while nobody points at it or works inside it. */
const TOAST_MS = 8000;

export interface ToastProps {
  /** What just happened ("Temps manuel approuvé pour Camille Roux."). */
  message: string;
  /** One way back, usually undo. */
  action?: { label: string; onClick(): void };
  /** Called by the close button, Escape inside the toast, or when it times out. */
  onClose(): void;
}

/**
 * A graphite confirmation floating at the bottom of the window (`role="status"`, announced
 * politely). It goes after 8 s, held while hovered or focused so its action stays reachable.
 */
export function Toast({ message, action, onClose }: ToastProps) {
  const locale = useDocumentLocale();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const expire = useEffectEvent(() => onClose());

  useEffect(() => {
    if (hovered || focused) return;
    const timer = setTimeout(expire, TOAST_MS);
    return () => clearTimeout(timer);
  }, [hovered, focused]);

  return (
    <div
      role="status"
      className={s.toast}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose();
      }}
    >
      <Icon name="check" className={s.icon} />
      <span className={s.message}>{message}</span>
      {action && (
        <button type="button" className={s.action} onClick={action.onClick}>
          {action.label}
        </button>
      )}
      <button type="button" className={s.close} aria-label={t(locale, 'ui.close')} onClick={onClose}>
        <Icon name="x" />
      </button>
    </div>
  );
}

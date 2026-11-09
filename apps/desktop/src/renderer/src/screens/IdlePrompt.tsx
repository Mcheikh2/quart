import { useRef, useState } from 'react'
import { t } from '@quart/shared'
import type { IdleResolution } from '../../../main/tracking/idle'
import type { AppView } from '../../../shared/bridge'
import k from '../components/kit.module.css'
import { cx, useFocusTrap } from '../hooks'
import { idlePromptModel } from '../view'
import { quart } from '../runtime'

/** Labels closer than this to an end of the bar would collide with it. */
const MIN_LABEL_GAP = 0.14

/**
 * "No activity since 14:05 (12 min)" (a-desktop.png, approved as drawn). Keeping is the default;
 * both discards say what happens next. Escape doesn't answer: only the person decides, and a
 * prompt left open is discarded if the timer is stopped another way.
 */
export function IdlePrompt({ view, now, tz }: { view: AppView; now: Date; tz: string }) {
  const sheet = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  // The dialog itself takes focus, not "Keep": a stray Enter must not answer for the person.
  useFocusTrap(sheet, sheet)
  const locale = view.locale
  const m = idlePromptModel(view, locale, now, tz)
  if (!m) return null

  const answer = async (choice: IdleResolution) => {
    if (busy) return
    setBusy(true)
    try {
      await quart().resolveIdle(choice)
    } finally {
      setBusy(false)
    }
  }
  const pct = `${(m.idleStart * 100).toFixed(2)}%`
  const showIdleLabel = m.idleStart > MIN_LABEL_GAP && m.idleStart < 1 - MIN_LABEL_GAP

  return (
    <>
      <div className={k.dim} />
      <div
        ref={sheet}
        className={k.sheet}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="idle-title"
        aria-describedby="idle-body"
        tabIndex={-1}
      >
        <span className={k.badge}>
          <i className={cx(k.g, k.idle)} aria-hidden="true" />
          {t(locale, 'desktop.idle.badge')}
        </span>
        <h3 id="idle-title">{m.title}</h3>
        <p id="idle-body">{m.body}</p>
        <div className={k.tlbar} aria-hidden="true">
          <i className={k.work} style={{ left: 0, width: pct }} />
          <i className={k.idle} style={{ left: pct, right: 0 }} />
        </div>
        <div className={k.axis} aria-hidden="true">
          <span style={{ left: 0 }}>{m.axis.from}</span>
          {showIdleLabel && <span style={{ left: pct, transform: 'translateX(-50%)' }}>{m.axis.idle}</span>}
          <span style={{ right: 0 }}>{m.axis.to}</span>
        </div>
        <button type="button" className={cx(k.btn, k.pri, k.lg, k.full)} disabled={busy} onClick={() => void answer('keep')}>
          {m.keep}
        </button>
        <button type="button" className={cx(k.btn, k.sec, k.lg, k.full)} disabled={busy} onClick={() => void answer('discard_continue')}>
          {t(locale, 'desktop.idle.discardContinue')}
        </button>
        <button type="button" className={cx(k.btn, k.lg, k.full, k.verm)} disabled={busy} onClick={() => void answer('discard_stop')}>
          {t(locale, 'desktop.idle.discardStop')}
        </button>
      </div>
    </>
  )
}

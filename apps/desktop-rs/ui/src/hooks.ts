import { useEffect, useRef, useState, type RefObject } from 'react'
import type { AppView } from './bridge'
import { currentTime, quart } from './runtime'

/** The bridge's view: the first one asked for, then every one the app sends. */
export function useAppView(): { view: AppView | null; error: string | null } {
  const [view, setView] = useState<AppView | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    let sent = false
    // Listening first, so no change falls between the two; a view sent meanwhile is the newer one.
    const off = quart().onView((v) => {
      sent = true
      if (live) setView(v)
    })
    quart().getView().then(
      (v) => live && !sent && setView(v),
      (e: unknown) => live && setError(String(e)),
    )
    return () => {
      live = false
      off()
    }
  }, [])
  return { view, error }
}

/** The current time, every `ms` (the running timer's seconds). */
export function useNow(ms = 1000): Date {
  const [now, setNow] = useState(currentTime)
  useEffect(() => {
    const id = setInterval(() => setNow(currentTime()), ms)
    return () => clearInterval(id)
  }, [ms])
  return now
}

/** Calls `onAway` on a press outside every given element, or on Escape. */
export function useDismiss(open: boolean, refs: Array<RefObject<HTMLElement | null>>, onAway: () => void): void {
  const away = useRef(onAway)
  away.current = onAway
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (refs.some((r) => r.current?.contains(e.target as Node))) return
      away.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') away.current()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
    // The refs are stable objects; only opening and closing matter.
  }, [open])
}

/** Keeps Tab inside `ref` while it is mounted (a dialog), and focuses `initial` first. */
export function useFocusTrap(ref: RefObject<HTMLElement | null>, initial?: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = ref.current
    if (!root) return
    const before = document.activeElement as HTMLElement | null
    ;(initial?.current ?? root.querySelector<HTMLElement>('button, [href], input'))?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const items = [...root.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled)')]
      if (items.length === 0) return
      const first = items[0]!
      const last = items[items.length - 1]!
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      } else if (!root.contains(document.activeElement)) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (before && document.contains(before)) before.focus()
    }
    // Set up once, when the dialog mounts.
  }, [])
}

/** Class names, skipping the falsy ones. */
export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(' ')
}

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { cx, useDismiss } from '../hooks'
import { Icon } from './Icon'
import k from './kit.module.css'

export interface PickerOption {
  /** null: "No task". */
  id: string | null
  label: string
}

interface Props {
  id?: string
  label: string
  value: string | null
  options: PickerOption[]
  /** Shown when nothing is picked. */
  placeholder: string
  filterLabel: string
  noMatch: string
  disabled?: boolean
  className?: string
  onPick(id: string | null): void
}

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()

/**
 * A select drawn as the kit's field: a button that opens a list with a filter. Type to filter,
 * arrows to move, Enter to pick, Escape to close. Long names truncate in the field and show in
 * full in the list and its tooltip.
 */
export function Picker({ id, label, value, options, placeholder, filterLabel, noMatch, disabled, className, onPick }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [place, setPlace] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  const selected = options.find((o) => o.id === value) ?? null

  const shown = useMemo(() => {
    const q = fold(query.trim())
    return q ? options.filter((o) => fold(o.label).includes(q)) : options
  }, [options, query])

  const close = (refocus: boolean) => {
    setOpen(false)
    if (refocus) button.current?.focus()
  }
  useDismiss(open, [button, pop], () => close(false))

  useLayoutEffect(() => {
    if (!open || !button.current) return
    const r = button.current.getBoundingClientRect()
    const top = r.bottom
    setPlace({ top, left: r.left, width: r.width, maxHeight: Math.max(160, window.innerHeight - top - 12) })
  }, [open])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setActive(Math.max(0, options.findIndex((o) => o.id === value)))
    // Opening only.
  }, [open])

  // Keeps the active option in view, scrolling the list only (never the window).
  useEffect(() => {
    const el = document.getElementById(`${listId}-${active}`)
    const box = list.current
    if (!open || !el || !box) return
    if (el.offsetTop < box.scrollTop) box.scrollTop = el.offsetTop
    else if (el.offsetTop + el.offsetHeight > box.scrollTop + box.clientHeight) {
      box.scrollTop = el.offsetTop + el.offsetHeight - box.clientHeight
    }
  }, [active, open, listId])

  const pick = (o: PickerOption | undefined) => {
    if (!o) return
    close(true)
    if (o.id !== value) onPick(o.id)
  }

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((i) => Math.min(shown.length - 1, i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      pick(shown[active])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close(true)
    } else if (e.key === 'Tab') {
      close(false)
    }
  }

  // In a portal: it floats over the window and never shifts the fields around it.
  const popover =
    open && place ? (
      <div
        ref={pop}
        className={k.pop}
        style={{ top: place.top, left: place.left, width: place.width, maxHeight: place.maxHeight }}
      >
        <span className={k.fld}>
          <Icon name="search" />
          <input
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={shown.length > 0 ? `${listId}-${active}` : undefined}
            aria-label={filterLabel}
            placeholder={filterLabel}
            spellCheck={false}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKey}
          />
        </span>
        <div ref={list} className={k.opts} role="listbox" id={listId} aria-label={label}>
          {shown.length === 0 && <p className={k.optNone}>{noMatch}</p>}
          {shown.map((o, i) => {
            const on = o.id === value
            return (
              <div
                key={o.id ?? 'none'}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={on}
                title={o.label}
                className={cx(k.opt, i === active && k.active, on && k.on)}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(o)}
              >
                <span className={k.tx}>{o.label}</span>
                {on && <Icon name="check" />}
              </div>
            )
          })}
        </div>
      </div>
    ) : null

  return (
    <>
      <button
        ref={button}
        id={id}
        type="button"
        className={cx(k.fld, className, open && k.focus)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${selected?.label ?? placeholder}`}
        title={selected?.label}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            setOpen(true)
          }
        }}
      >
        <span className={cx(k.tx, !selected && k.ph)}>{selected?.label ?? placeholder}</span>
        <Icon name="chev" />
      </button>
      {popover && createPortal(popover, document.body)}
    </>
  )
}
